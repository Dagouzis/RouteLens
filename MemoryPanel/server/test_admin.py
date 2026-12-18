"""Offline tests. Only generated databases and dummy client strings are used."""
import datetime as dt
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import memory_admin as admin


class AdminTests(unittest.TestCase):
    def setUp(self):
        workspace = tempfile.TemporaryDirectory()
        self.addCleanup(workspace.cleanup)
        self.root = Path(workspace.name)
        self.out = self.root / "snapshots"
        self.path = self.root / "合成 #1.db"
        self.db = sqlite3.connect(self.path, isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT,
                                  tier TEXT, expires_at TEXT, text TEXT);
            INSERT INTO memories VALUES(1,'project.x','warm','','sample body');
            CREATE TABLE "history entries"(k TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID;
            INSERT INTO "history entries" VALUES('a',x'0001'),('b',NULL);
        """)

    def test_consistent_wal_snapshot_and_restore(self):
        original = admin.copy_database
        def concurrent_write(src, target):
            if target.name != "restored.sqlite3":
                self.db.execute("INSERT INTO memories(text) VALUES ('after the read transaction')")
            original(src, target)
        with patch.object(admin, "copy_database", concurrent_write):
            report = admin.backup(self.path, self.out)
        self.assertEqual(report["verified"]["tables"],
                         {"history entries": 2, "memories": 1, "sqlite_sequence": 1})
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM memories").fetchone()[0], 2)
        self.assertTrue(admin.inspect(self.out)["ok"])
        self.assertIn("drill_success_utc", admin.inspect(self.out, verify=True))
        snapshot = self.out / report["snapshot"]
        if os.name == "posix":
            self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(list(self.out.iterdir())), 2)
        self.assertNotIn("sample body", json.dumps(report))
        with snapshot.open("ab") as f:
            f.write(b"damage")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            admin.inspect(self.out, verify=True)

    def test_retention_after_success_only(self):
        start = dt.datetime(2026, 12, 1, tzinfo=admin.UTC)
        with patch.object(admin, "now", return_value=start):
            old = admin.backup(self.path, self.out)
        unrelated = self.out / "my-other.db"
        unrelated.write_bytes(b"preserve this")
        with patch.object(admin, "now", return_value=start + dt.timedelta(days=15)):
            self.assertFalse(admin.inspect(self.out)["ok"])
            with patch.object(admin, "drill", side_effect=ValueError("failed drill")):
                with self.assertRaises(ValueError):
                    admin.backup(self.path, self.out)
            self.assertEqual(admin.names(self.out), [old["snapshot"]])
            report = admin.backup(self.path, self.out)
            self.assertEqual(report["retention"]["removed"], [old["snapshot"]])
        self.assertEqual(unrelated.read_bytes(), b"preserve this")
        with self.assertRaises(ValueError):
            admin.inspect(self.out, "../live.db", verify=True)

    def test_preflight_does_not_execute_module_or_modify_rows(self):
        server = self.root / "rules.py"
        server.write_text('''raise SystemExit("must not execute")
VALID_TIERS = ("index","core","temp","warm")
CLASS_ALIASES = {"projects": "project"}
KEY_RE = re.compile(r"^[a-z][a-z0-9_]{1,23}\\.[a-z0-9_]{1,48}$")
''', encoding="utf-8")
        self.db.executescript("""
            INSERT INTO memories VALUES(2,'Projects.X','temp','','');
            INSERT INTO memories VALUES(3,'bad key','oops','2026-W01-1','');
            INSERT INTO memories VALUES(4,'','warm','2026-12-14','');
            INSERT INTO memories VALUES(5,'todo.ok','temp','2026-12-15','');
            ALTER TABLE memories ADD COLUMN deleted_at TEXT;
            INSERT INTO memories VALUES(6,'todo.ok','temp','2026-12-12','','2026-12-13 12:34:56');
        """)
        with patch.object(admin, "now", return_value=dt.datetime(2026, 12, 14, 16, tzinfo=admin.UTC)):
            report = admin.preflight(self.path, server)
        issues = report["issues"]
        self.assertFalse(report["ok"])
        self.assertEqual(report["rows"], 5)
        self.assertEqual(issues["alias_collisions"], [{"canonical": "project.x", "ids": [1, 2]}])
        self.assertEqual(issues["temp_without_expiry"], [2])
        self.assertEqual(issues["missing_keys"], [4])
        for kind in ("invalid_keys", "invalid_dates", "invalid_tiers"):
            self.assertEqual(issues[kind], [3])
        self.assertEqual(report["expired_ids"], [4])
        self.assertEqual(report["expired_only_in_utc8_ids"], [4])
        self.assertNotIn("bad key", json.dumps(report))
        self.assertEqual(self.db.execute("SELECT key FROM memories WHERE id=2").fetchone()[0], "Projects.X")

    def test_clients_dummy_only_no_overwrite_or_output(self):
        path = self.root / "private" / "clients.json"
        values = ["dummy-" + c for c in admin.CLIENTS]
        with patch.object(admin.secrets, "token_urlsafe", side_effect=values) as token:
            report = admin.init_clients(path)
            with self.assertRaises(FileExistsError):
                admin.init_clients(path)
        self.assertEqual(set(admin.CLIENTS), {"codex", "antigravity", "claude", "memorypanel"})
        self.assertEqual(token.call_count, len(admin.CLIENTS))
        self.assertTrue(all(call.args == (32,) for call in token.call_args_list))
        self.assertNotIn("dummy-", json.dumps(report))
        clients = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual([c for c in clients if clients[c]["role"] == "admin"], ["memorypanel"])
        self.assertEqual({v["token"] for v in clients.values()}, set(values))
        if os.name == "posix":
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

        custom_path = self.root / "private" / "custom-clients.json"
        custom_report = admin.init_clients(custom_path, clients="agent_a,agent_b")
        self.assertEqual(custom_report["clients"], ["agent_a", "agent_b", "memorypanel"])
        custom_clients = json.loads(custom_path.read_text(encoding="utf-8"))
        self.assertEqual(custom_clients["memorypanel"]["role"], "admin")
        self.assertEqual(custom_clients["agent_a"]["role"], "writer")
        with self.assertRaises(ValueError):
            admin.init_clients(self.root / "private" / "bad.json", clients="Bad-Name!")


if __name__ == "__main__":
    unittest.main()
