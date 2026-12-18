"""Disposable synthetic data only. No real SSH connection, file or account setup."""
import datetime as dt
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch, MagicMock

import memory_admin as admin
import offsite as off


class OffsiteTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.remote = self.root / "synthetic"
        self.home = self.root / "home"
        self.local = self.home / "AppData" / "Local"
        self.local.mkdir(parents=True)
        fake_home = patch.object(Path, "home", return_value=self.home)
        fake_home.start()
        self.addCleanup(fake_home.stop)
        database = self.root / "synthetic.db"
        with closing(sqlite3.connect(database)) as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE memories(id INTEGER PRIMARY KEY, text TEXT, deleted_at TEXT);
                CREATE TABLE memory_history(id INTEGER, snapshot TEXT);
                INSERT INTO memories VALUES (1, 'SYNTHETIC-BODY', NULL), (2, 'discarded', '2026-12-01');
                INSERT INTO memory_history VALUES (1, 'SYNTHETIC-OLD');
            """)
            self.report = admin.backup(database, self.remote)
        self.data = off.frame(self.remote)
        self.name = self.report["snapshot"]

    def test_validated_frames(self):
        meta, raw, _ = off.validate(self.data, True)
        self.assertEqual(meta["verified"]["tables"], {"memories": 2, "memory_history": 1})
        self.assertEqual(raw, (self.remote / self.name).read_bytes())
        for data in (b"", b"bad", self.data[:-1], self.data + b"x",
                     self.data.replace(b'"memories":2', b'"memories":9')):
            with self.assertRaises(off.Rejected):
                off.validate(data, True)
        with self.assertRaises(off.Rejected):
            off.bounded(io.BytesIO(b"1234"), 3)
        with (self.remote / self.name).open("ab") as f:
            f.write(b"x")
        with self.assertRaises(ValueError):
            off.frame(self.remote)

    def test_time_boundaries(self):
        complete = dt.datetime.fromisoformat(self.report["last_success_utc"])
        for delta in (-1, 37):
            with patch.object(admin, "now", return_value=complete + dt.timedelta(hours=delta)):
                with self.assertRaises(off.Rejected):
                    off.frame(self.remote)
                with self.assertRaises(off.Rejected):
                    off.validate(self.data, True)

    @patch.dict(os.environ, {"SystemRoot": "mock-system"})
    @patch.object(off.subprocess, "Popen")
    def test_ssh_is_fixed_and_checks_exit(self, popen):
        proc = MagicMock()
        popen.return_value.__enter__.return_value = proc
        proc.stdout = io.BytesIO(self.data)
        proc.wait.return_value = 0
        for host in ("", "-oBatchMode=no", "a;cmd", "name @other", "../bad", "name\n"):
            with self.assertRaises(off.Rejected):
                off.fetch(host)
        for bad_dir in ("relative/path", "/opt/a;id", "/opt/../etc", "/opt/with space", "/opt/$HOME"):
            with self.assertRaises(off.Rejected):
                off.fetch("bot@example.local", remote_dir=bad_dir)
        popen.assert_not_called()
        self.assertEqual(off.fetch("bot@example.local"), self.data)
        cmd = popen.call_args.args[0]
        self.assertEqual(cmd[-2:], ["bot@example.local", off.REMOTE])
        self.assertIn("-oStrictHostKeyChecking=yes", cmd)
        self.assertIn("-oBatchMode=yes", cmd)
        self.assertIn("-T", cmd)
        proc.stdout = io.BytesIO(self.data)
        self.assertEqual(off.fetch("bot@example.local", remote_dir="/srv/memory-mcp"), self.data)
        self.assertEqual(popen.call_args.args[0][-1], off.remote_command("/srv/memory-mcp"))
        proc.stdout = io.BytesIO(self.data)
        proc.wait.return_value = 255
        with self.assertRaises(off.Rejected):
            off.fetch("example.local")

    @unittest.skipUnless(os.name == "nt" and sys.version_info >= (3, 13), "Windows DPAPI")
    def test_dpapi_receive_verify_duplicate_recovery(self):
        store = off.private_store(None)
        self.assertEqual(store, self.local / "SharedMemoryBackups")
        with patch.object(off.sys, "stdin") as stdin, redirect_stdout(io.StringIO()) as report:
            stdin.isatty.return_value = False
            stdin.buffer = io.BytesIO(self.data)
            self.assertEqual(off.main(["receive"]), 0)
        self.assertNotIn("SYNTHETIC", report.getvalue())
        result = json.loads(report.getvalue())
        package = store / result["package"]
        enc = package.read_bytes()
        self.assertNotIn(b"SYNTHETIC", enc)
        self.assertNotIn(b"SQLite format", enc)
        self.assertEqual(off.save(store, self.data)["status"], "already_saved")
        self.assertEqual(len(list(store.rglob("*"))), 1)
        self.assertTrue(off.inspect(store)["verified"])
        self.assertEqual(enc, package.read_bytes())
        recovered = store / off.inspect(store, package.name, recover=True)["recovery_dir"]
        self.assertEqual((recovered / self.name).read_bytes(), (self.remote / self.name).read_bytes())
        self.assertTrue(admin.inspect(recovered, verify=True)["ok"])
        future = admin.now() + dt.timedelta(days=5)
        with patch.object(admin, "now", return_value=future):
            self.assertFalse(off.inspect(store)["ok"])
            self.assertTrue(off.inspect(store, recover=True)["ok"])
            with self.assertRaises(off.Rejected):
                off.save(store, self.data)
        package.write_bytes(enc + b"x")
        with self.assertRaises(off.Rejected):
            off.inspect(store)
        package.write_bytes(enc[:len(enc) // 2] + b"x")
        with self.assertRaises(off.Rejected):
            off.inspect(store)
        with self.assertRaises(off.Rejected):
            off.save(store, self.data)
        self.assertEqual(package.read_bytes(), enc[:len(enc) // 2] + b"x")

    @unittest.skipUnless(os.name == "nt" and sys.version_info >= (3, 13), "Windows private stores")
    def test_reject_unsafe_paths_and_partial_frames(self):
        store = off.private_store(None)
        for path in [self.root, store / "../bad", store / ".git", self.remote]:
            with self.assertRaises(off.Rejected):
                off.private_store(path)
        for name in ["../" + self.name + off.SUFFIX, self.name, "missing"]:
            with self.assertRaises(off.Rejected):
                off.inspect(store, name)
        with self.assertRaises(off.Rejected):
            off.save(store, self.data[:-2])
        self.assertEqual(list(store.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
