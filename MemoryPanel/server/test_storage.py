"""Offline SQLite regression tests. No service startup or external calls."""
import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, nullcontext
from pathlib import Path
from unittest.mock import patch

import server as s


class StorageTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.addCleanup(setattr, s, "DB_PATH", s.DB_PATH)
        s.DB_PATH = str(Path(folder.name) / "synthetic.sqlite3")
        identity = s.IDENTITY.set(("codex", "writer"))
        self.addCleanup(s.IDENTITY.reset, identity)
        s.migrate()

    def admin(self):
        s.IDENTITY.set(("memorypanel", "admin"))

    def ok(self, tool, *args, **kwargs):
        result = json.loads(tool(*args, **kwargs))
        self.assertTrue(result["ok"], result)
        return result

    def rejected(self, tool, *args, **kwargs):
        result = json.loads(tool(*args, **kwargs))
        self.assertFalse(result["ok"], result)
        self.assertTrue(result["error"], result)
        return result["error"]

    def test_credential_guard_does_not_echo_or_persist_input(self):
        ident = "11111111-2222-3333-4444-555555555555"
        for value in ("vless://" + ident + "@example.invalid", "密码 DemoExample42",
                      "api_key=demo-EXAMPLE-123", 'TOKEN": "fake_demo_value"',
                      "Bearer not_a_real_token", "-----BEGIN OPENSSH PRIVATE KEY-----",
                      "https://sample:demo@example.invalid", "UUID：" + ident,
                      "sid：abcdef1234567890", "pbk：" + "A"*43):
            with self.subTest(kind=value[:3]):
                reply = json.loads(s.upsert("pref.test", value, expected_version=0))
                self.assertFalse(reply["ok"])
                self.assertEqual(reply["error"], "credential_detected")
                self.assertNotIn(value, json.dumps(reply, ensure_ascii=False))
        self.assertEqual(self.rejected(s.upsert, "node.demo", ident, expected_version=0),
                         "credential_detected")
        self.assertEqual(json.loads(s.stats())["total"], 0)
        r = self.ok(s.upsert, "project.example", "版本 ID " + ident + "\n密码：见本地存档",
                    expected_version=0)
        for field in ("title", "tags", "text"):
            self.assertEqual(self.rejected(s.patch, r["id"], 1, **{field:"password=demo_123456"}),
                             "credential_detected")
        self.assertEqual(self.ok(s.get, memory_id=r["id"])["item"], r["item"])
        self.admin()
        self.assertEqual(self.ok(s.history, memory_id=r["id"])["items"], [])

    def test_credential_guard_allows_cleanup_but_blocks_secret_restore(self):
        r = self.ok(s.upsert, "node.demo", "server notes", expected_version=0)
        with s.db(True) as db:
            db.execute("UPDATE memories SET text=? WHERE id=?", ("UUID：" + "a"*8 + "-bbbb-cccc-dddd-" + "e"*12, r["id"]))
        self.ok(s.patch, r["id"], 1, text="UUID：见本机节点配置")
        self.admin()
        self.assertEqual(self.rejected(s.restore, r["id"], 1, 2), "credential_detected")
        self.assertEqual(self.ok(s.get, memory_id=r["id"])["item"]["version"], 2)

    def test_racing_create_and_patch_have_one_winner(self):
        def race(fn):
            barrier = threading.Barrier(2)
            def invoke(name):
                s.IDENTITY.set((name, "writer"))
                barrier.wait(timeout=10)
                return json.loads(fn(name))
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(invoke, ("codex", "claude")))
            self.assertEqual(sum(r["ok"] for r in results), 1, results)
            rejected = next(r for r in results if not r["ok"])
            self.assertIn(rejected["error"], ("version_conflict", "key_exists"))
            self.assertEqual(rejected["status"], 409)
            return next(r for r in results if r["ok"])
        row = race(lambda name: s.upsert("pref.editor", name, expected_version=0))
        self.assertEqual(row["version"], 1)
        edited = race(lambda name: s.patch(row["id"], expected_version=1, text="value-" + name))
        self.assertEqual(edited["version"], 2)
        self.assertEqual(self.ok(s.get, key="pref.editor")["item"]["text"], edited["item"]["text"])
        self.assertEqual(self.rejected(s.upsert, "pref.editor", "stale", expected_id=row["id"],
                                       expected_version=1), "version_conflict")

    def test_implicit_preservation_explicit_clear(self):
        row = self.ok(s.upsert, "project.docs", "body", title="Title", tags="one,two",
                      tier="core", expires_at="2099-12-31")
        edit = self.ok(s.upsert, "project.docs", "new", expected_id=row["id"], expected_version=row["version"])
        for key in ("title", "tags", "tier", "expires_at"):
            self.assertEqual(edit["item"][key], row["item"][key])
        cleared = self.ok(s.patch, row["id"], edit["version"], tags="", expires_at="")
        self.assertEqual((cleared["item"]["tags"], cleared["item"]["expires_at"]), ("", ""))
        self.assertEqual((cleared["item"]["text"], cleared["item"]["tier"]), ("new", "core"))
        self.rejected(s.patch, row["id"], cleared["version"], text="   ")

    def test_expiry_validation_and_visibility(self):
        self.rejected(s.upsert, "todo.err", "body", tier="temp")
        self.rejected(s.upsert, "todo.err", "body", tier="typo")
        for bad in ("2027-02-29", "2026-W01-1", "20260102"):
            self.rejected(s.upsert, "todo.err", "body", tier="temp", expires_at=bad)
        row = self.ok(s.upsert, "todo.future", "still active", tier="temp", expires_at="2099-01-01")
        self.rejected(s.patch, row["id"], row["version"], expires_at="")
        # Simulate a date crossing the expiry boundary without waiting or changing the clock.
        with closing(sqlite3.connect(s.DB_PATH)) as db:
            db.execute("UPDATE memories SET expires_at = '2001-01-01' WHERE id=?", (row["id"],))
            db.commit()
        self.assertEqual(self.rejected(s.get, memory_id=row["id"]), "expired")
        self.admin()
        self.assertTrue(self.ok(s.get, key="todo.future", include_expired=True)["item"]["expired"])
        before = self.ok(s.compact, dry_run=True)
        self.assertEqual(before["expired_count"], 1)
        self.ok(s.patch, row["id"], row["version"], expires_at="2099-01-02")
        self.assertEqual(self.rejected(s.compact, dry_run=False,preview_id=before["preview_id"]), "preview_changed")
        after = self.ok(s.compact, dry_run=False,preview_id=self.ok(s.compact)["preview_id"])
        self.assertEqual((after["purged"], after["moved_to_trash"]), (0, 0))
        self.ok(s.get, key="todo.future")

    def test_compact_moves_then_purges_after_retention(self):
        self.admin()
        row = self.ok(s.upsert, "todo.expire", "body", tier="temp", expires_at="2099-12-31")
        with closing(sqlite3.connect(s.DB_PATH)) as db:
            db.execute("UPDATE memories SET expires_at='2001-01-01' WHERE id=?", (row["id"],))
            db.commit()
        preview = self.ok(s.compact)
        self.assertEqual((preview["moved_to_trash"], preview["expired_count"]), (0, 1))
        self.assertEqual(self.rejected(s.compact,dry_run=False),"preview_changed")
        first = self.ok(s.compact, dry_run=False,preview_id=preview["preview_id"])
        self.assertEqual((first["moved_to_trash"], first["purged"]), (1, 0))
        self.assertEqual(self.ok(s.list_page, deleted=True)["items"][0]["id"], row["id"])
        self.assertEqual(self.ok(s.compact, dry_run=False,preview_id=self.ok(s.compact)["preview_id"])["purged"], 0)
        with closing(sqlite3.connect(s.DB_PATH)) as db:
            db.execute("UPDATE memories SET deleted_at='2001-01-02 00:00:00' WHERE id=?", (row["id"],))
            db.commit()
        self.assertEqual(self.ok(s.compact)["purgeable"], 1)
        self.assertEqual(self.ok(s.compact, dry_run=False,preview_id=self.ok(s.compact)["preview_id"])["purged"], 1)
        with closing(sqlite3.connect(s.DB_PATH)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM memory_history").fetchone()[0], 0)
        self.rejected(s.history, row["id"])

    def test_alias_and_rename(self):
        row = self.ok(s.upsert, "projects.sample", "body")
        self.assertEqual(row["item"]["key"], "project.sample")
        for key in ("project.sample", "projects.sample", "proj.sample"):
            self.assertEqual(self.ok(s.get, key=key)["item"]["id"], row["id"])
        indexed = json.loads(s.index(prefix="projects."))["items"]
        self.assertEqual(indexed[0]["key"], "project.sample")
        self.assertNotIn("text", indexed[0])
        self.rejected(s.upsert, "app.sample", "conflicting insert", expected_version=0)
        self.admin()
        renamed = self.ok(s.rename, row["id"], "projects.renamed", row["version"])
        self.assertEqual(renamed["item"]["key"], "project.renamed")
        self.rejected(s.get, key="project.sample")
        self.rejected(s.rename, row["id"], "project.other", row["version"])

    def test_history_limit(self):
        self.admin()
        row = self.ok(s.upsert, "study.versions", "v1")
        for i in range(2, 9):
            row = self.ok(s.patch, row["id"], row["version"], text=f"v{i}")
        history = self.ok(s.history, row["id"])
        self.assertEqual([item["version"] for item in history["items"]], [7, 6, 5, 4, 3])
        self.assertEqual(history["current"]["version"], 8)
        self.rejected(s.restore, row["id"], 1, 8)
        restored = self.ok(s.restore, row["id"], 3, 8)
        self.assertEqual((restored["version"], restored["item"]["text"]), (9, "v3"))

    def test_soft_delete_key_reuse_and_recovery(self):
        self.admin()
        old = self.ok(s.upsert, "study.topic", "old")
        removed = self.ok(s.forget, old["id"], old["version"])
        self.rejected(s.get, memory_id=old["id"])
        self.ok(s.get, memory_id=old["id"], include_deleted=True)
        other = self.ok(s.upsert, "study.topic", "new")
        self.assertNotEqual(other["id"], old["id"])
        self.assertEqual(self.rejected(s.restore, old["id"], 0, removed["version"]), "key_exists")
        restored = self.ok(s.restore, old["id"], 0, removed["version"], new_key="study.old")
        self.assertEqual(restored["item"]["text"], "old")
        self.assertEqual(self.ok(s.get, key="study.topic")["item"]["id"], other["id"])
        self.assertEqual(self.ok(s.get, key="study.old")["item"]["id"], old["id"])

    def test_stale_identity_cannot_modify_recreated_key_at_same_version(self):
        self.admin()
        key = "study.reused"
        old = self.ok(s.upsert, key, "first", expected_version=0)
        self.rejected(s.forget, key=key, expected_version=old["version"])
        self.ok(s.forget, key=key, expected_id=old["id"], expected_version=old["version"])
        new = self.ok(s.upsert, key, "second", expected_version=0)
        self.assertNotEqual(old["id"], new["id"])
        self.assertEqual(old["version"], new["version"])
        for tool in (s.upsert, s.remember, s.forget):
            fields = {} if tool is s.forget else {"text": "stale"}
            self.rejected(tool, key=key, expected_version=old["version"], **fields)
            error = self.rejected(tool, key=key, expected_version=old["version"],
                                  expected_id=old["id"], **fields)
            self.assertEqual(error, "version_conflict")
        self.assertEqual(self.ok(s.get, key=key)["item"]["text"], "second")
        current = self.ok(s.remember, key=key, text="third", expected_id=new["id"], expected_version=1)
        self.assertEqual(current["version"], 2)

    def test_read_only_and_admin_permissions(self):
        row = self.ok(s.upsert, "pref.check", "safe")
        self.rejected(s.forget, row["id"], row["version"])
        self.rejected(s.compact, dry_run=False)
        self.rejected(s.history, row["id"])
        self.rejected(s.restore, row["id"], 0, row["version"])
        self.assertEqual(self.rejected(s.list_page, deleted=True), "forbidden")
        s.IDENTITY.set(("legacy", "reader"))
        self.ok(s.get, key="pref.check")
        self.rejected(s.upsert, "pref.new", "bad")
        self.rejected(s.patch, row["id"], row["version"], text="bad")
        self.rejected(s.rename, row["id"], "pref.new", row["version"])
        self.rejected(s.forget, row["id"], row["version"])
        self.rejected(s.compact, dry_run=False)
        self.assertEqual(self.ok(s.get, key="pref.check")["item"]["text"], "safe")

    def test_pages_are_consistent_or_require_restart(self):
        ids = [self.ok(s.upsert, f"study.p{i}", f"body {i}")["id"] for i in range(5)]
        first = self.ok(s.list_page, limit=2)
        self.assertEqual(first["total"], 5)
        cursor, rev = first["next_after_id"], first["revision"]
        self.assertEqual(self.rejected(s.list_page, after_id=cursor), "snapshot_changed")
        page, seen = first, []
        while True:
            seen.extend(i["id"] for i in page["items"])
            if not page["has_more"]:
                break
            self.assertLess(len(seen), 5)
            page = self.ok(s.list_page, after_id=page["next_after_id"], revision=rev, limit=2)
        self.assertEqual(seen, ids)
        self.ok(s.patch, ids[0], 1, text="changed")
        self.assertEqual(self.rejected(s.list_page, after_id=cursor, revision=rev), "snapshot_changed")
        self.assertGreater(self.ok(s.list_page)["revision"], rev)

    def test_source_review_date_and_summary_defaults(self):
        row = self.ok(s.upsert, "project.provenance", "literal 10% rate", source="claude",
                      last_verified_at="2000-01-01", review_after="2001-06-01")
        self.assertEqual(row["item"]["source"], "codex")
        self.assertTrue(row["item"]["review_due"])
        self.rejected(s.patch, row["id"], 1, review_after="1999-12-31")
        self.rejected(s.patch, row["id"], 1, last_verified_at="2099-12-31")
        s.IDENTITY.set(("claude", "writer"))
        edited = self.ok(s.patch, row["id"], 1, tags="new")["item"]
        self.assertEqual((edited["source"], edited["changed_by"]), ("codex", "claude"))
        self.ok(s.upsert, "project.unrelated", "literal 10X rate")
        results = json.loads(s.search("10%"))
        self.assertEqual([r["id"] for r in results], [row["id"]])
        self.assertNotIn("text", results[0])
        self.assertNotIn("text", json.loads(s.recent())[0])
        self.assertNotIn("titles", json.loads(s.classes())["classes"][0])

    @patch.object(s, "today", return_value="2028-02-26")
    def test_reminders_use_active_rows_and_the_same_calendar_window(self, clock):
        # Cross a leap day. The last valid day is inclusive, including today.
        empty = json.loads(s.classes())["reminders"]
        self.assertEqual(empty, dict(review_due=0, expiring=0, review_soon=0, as_of="2028-02-26", days=7))
        for name, expiry, review in (
            ("project.today", "2028-02-26", "2028-02-26"),
            ("project.past", "", "2028-01-01"),
            ("project.soon", "2028-02-29", "2028-02-27"),
            ("study.edge", "2028-03-04", "2028-03-04"),
            ("study.later", "2028-03-05", "2028-03-05"),
            ("study.none", "", ""),
            ("study.expired", "2028-02-25", "2028-02-25"),
        ):
            self.ok(s.upsert, name, "private body", title="heading", expires_at=expiry, review_after=review)
        self.admin()
        gone = self.ok(s.upsert, "study.removed", "gone", expires_at="2028-02-26", review_after="2028-02-27")
        self.ok(s.forget, gone["id"], gone["version"])
        s.IDENTITY.set(("legacy", "reader"))
        counts = dict(empty, review_due=2, expiring=3, review_soon=2)
        for include, total in ((False, 6), (True, 7)):
            root = json.loads(s.classes(include_expired=include))
            self.assertEqual(root["total_items"], total)
            self.assertEqual(root["reminders"], counts)
            self.assertNotIn("heading", str(root))
            for kind, expected in (
                ("review_due", {"project.today", "project.past"}),
                ("expiring", {"project.today", "project.soon", "study.edge"}),
                ("review_soon", {"project.soon", "study.edge"}),
            ):
                result = json.loads(s.index(include_expired=include, reminder=kind))
                self.assertEqual(result["reminders"], counts)
                self.assertEqual(result["count"], counts[kind])
                self.assertEqual({r["key"] for r in result["items"]}, expected)
                for r in result["items"]:
                    self.assertIn("review_after", r)
                    self.assertFalse({"text", "snippet"} & r.keys())
        branch = json.loads(s.index(prefix="projects.", reminder="review_soon", tier="warm"))
        self.assertEqual([r["key"] for r in branch["items"]], ["project.soon"])
        self.assertEqual(self.rejected(s.index, reminder="unknown"), "invalid_reminder")
        self.assertEqual(json.loads(s.classes(detail="full"))["reminders"], counts)
        clock.return_value = "2028-02-27"
        self.assertEqual(json.loads(s.classes())["reminders"],
                         dict(counts, as_of="2028-02-27", review_due=2, expiring=3, review_soon=2))
        s.IDENTITY.set(None)
        self.assertEqual(self.rejected(s.index, reminder="review_due"), "unauthorized")
        self.assertEqual(self.rejected(s.classes), "unauthorized")

    def test_class_counters_do_not_read_titles_or_bodies(self):
        self.ok(s.upsert, "project.private", "private body", title="heading", review_after="2000-01-01")
        with s.db() as conn, patch.object(s, "db", return_value=nullcontext(conn)):
            def metadata_only(op, table, column, *_):
                if op == sqlite3.SQLITE_READ and table == "memories" and column in ("text", "title"):
                    return sqlite3.SQLITE_DENY
                return sqlite3.SQLITE_OK
            conn.set_authorizer(metadata_only)
            self.assertEqual(json.loads(s.classes())["reminders"]["review_due"], 1)

    def test_v2_alias_collision_aborts_without_partial_schema_change(self):
        s.DB_PATH = str(Path(s.DB_PATH).with_name("synthetic-v2.sqlite3"))
        with closing(sqlite3.connect(s.DB_PATH)) as db:
            db.executescript("""
                CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT,
                    text TEXT NOT NULL, tags TEXT, source TEXT, created_at TEXT);
                CREATE UNIQUE INDEX idx_memories_unique_key ON memories(key) WHERE key<>'';
                INSERT INTO memories VALUES(1,'projects.x','first','','','2026-01-01');
                INSERT INTO memories VALUES(2,'project.x','second','','','2026-01-01');
            """)
        with self.assertRaises(RuntimeError):
            s.migrate()
        with closing(sqlite3.connect(s.DB_PATH)) as db:
            self.assertEqual(db.execute("SELECT key FROM memories ORDER BY id").fetchall(),
                             [("projects.x",), ("project.x",)])
            self.assertNotIn("version", [c[1] for c in db.execute("PRAGMA table_info(memories)")])
            self.assertIn("idx_memories_unique_key", [c[1] for c in db.execute("PRAGMA index_list(memories)")])
            db.execute("UPDATE memories SET key='project.y' WHERE id=2")
            db.commit()
        s.migrate()
        self.assertEqual(self.ok(s.get, key="project.x")["item"]["text"], "first")
        self.assertEqual(self.ok(s.get, key="project.y")["item"]["text"], "second")

    def test_v1_migration_reentrant(self):
        s.DB_PATH = str(Path(s.DB_PATH).with_name("synthetic-v1.sqlite3"))
        with closing(sqlite3.connect(s.DB_PATH)) as db:
            db.executescript("""
                CREATE TABLE memories(id INTEGER PRIMARY KEY AUTOINCREMENT,
                    text TEXT NOT NULL, tags TEXT, source TEXT, created_at TEXT);
                INSERT INTO memories VALUES(12,'legacy body','old','v1','2025-01-02 03:04:05');
                INSERT INTO memories VALUES(13,'legacy nulls',NULL,NULL,'2025-01-03 04:05:06');
            """)
        s.migrate()
        s.migrate()
        old = self.ok(s.get, memory_id=12)["item"]
        self.assertEqual((old["text"], old["tags"], old["source"]), ("legacy body", "old", "v1"))
        self.assertEqual(old["version"], 1)
        self.assertEqual(old["updated_at"], "2025-01-02 03:04:05")
        self.assertEqual(self.ok(s.patch, 13, 1, text="edited")["item"]["tags"], "")
        self.assertGreater(self.ok(s.upsert, "study.after", "new")["id"], 13)


if __name__ == "__main__":
    unittest.main()
