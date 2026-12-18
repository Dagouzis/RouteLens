"""Offline contract tests for the panel, its MCP adapter and the real SQLite service."""

import datetime as dt
import http.client
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from mcp_client import McpConfig, McpError, SharedMemoryClient, discover_mcp_config
from server import MemoryPanelHandler, MemoryPanelServer
import reflection

HERE = Path(__file__).resolve().parent
SERVER = next((HERE.parent / name / "server.py" for name in ("SharedMemoryServer", "server")
               if (HERE.parent / name / "server.py").is_file()), None)
if SERVER is None:
    raise RuntimeError("Place SharedMemoryServer next to MemoryPanel before running these tests.")
spec = importlib.util.spec_from_file_location("panel_test_memory_service", SERVER)
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)


class OfflineClient(SharedMemoryClient):
    """Replace only the wire. No discovery, real credential, server process or external network."""

    def __init__(self, directory):
        super().__init__(directory)
        self.identity = ("memorypanel", "admin")
        self._session_id = "local-test"
        self._config = McpConfig("http://127.0.0.1:8080/mcp", {"Authorization": "Bearer mock"},
                                 "test", panel=True)
        self.calls = []
        self.before = None
        self.legacy = False

    def _raw_post(self, payload, session_id):
        assert session_id == "local-test"
        name, args = payload["params"]["name"], payload["params"]["arguments"]
        self.calls.append((name, args))
        actor = service.IDENTITY.set(self.identity)
        try:
            if self.before:
                self.before(name, args)
            result = getattr(service, name)(**args)
            if self.legacy and name == "stats":
                result = json.dumps({**json.loads(result), "schema_version": "2.2"})
            wire = {"result": {"content": [{"type": "text", "text": result}]}}
            return 200, "application/json", session_id, json.dumps(wire)
        finally:
            service.IDENTITY.reset(actor)


class PanelTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = Path(directory.name)
        service.DB_PATH = str(self.directory / "test.sqlite3")
        service.migrate()
        self.client = OfflineClient(self.directory)
        self.http = MemoryPanelServer(("127.0.0.1", 0), self.client)
        self.addCleanup(self.http.server_close)
        self.port = self.http.server_port
        self.origin = f"http://127.0.0.1:{self.port}"
        silence = patch.object(MemoryPanelHandler, "log_message", lambda *args: None)
        silence.start()
        self.addCleanup(silence.stop)
        thread = threading.Thread(target=self.http.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        self.addCleanup(self.http.shutdown)

    def request(self, method, path, body=None, expected=200, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        if headers is None:
            headers = {"X-Memory-Panel": "1", "Origin": self.origin, "Content-Type": "application/json"}
        try:
            conn.request(method, path, body=json.dumps(body) if body is not None else None, headers=headers)
            res = conn.getresponse()
            raw = res.read()
            self.assertEqual(res.status, expected, (method, path, res.status, raw[:200]))
            if res.getheader("Content-Type").startswith("application/json"):
                data = json.loads(raw)
                self.assertIs(data["ok"], expected < 300)
                self.assertNotIn("Bearer mock", str(data))
                return data
            return raw
        finally:
            conn.close()

    def create(self, key="test.first", **fields):
        return self.request("POST", "/api/memories", {
            "key": key, "text": "正文", "source": "untrusted", **fields,
        }, 201)["result"]["item"]

    def candidate(self, **values):
        return {"key":"lesson.build", "title":"发布前先做离线预检", "project":"演示项目",
                "context":"构建发布流程", "problem":"上线后才发现配置漏项", "method":"先执行自动化预检脚本",
                "limits":"预检无法替代真实环境验收", "tags":["build","release"],
                "evidence":["演练 A 拦截了缺失的环境变量","演练 B 发现静态资源路径错误"], **values}

    def test_reflection_local_queue_validation_and_dedup(self):
        box = self.http.inbox
        self.assertFalse(box.path.exists())
        self.assertEqual(self.request("GET","/api/reflections")["items"],[])
        for bad in [{"key":"project.other"},{"base_version":1},{"evidence":["only"]},
                    {"evidence":["same proof","SAME proof!"]},{"method":"密码 DemoExample42"},
                    {"tags":["Bearer not-a-real-secret"]},{"tier":"core"},{"verified_on":"2999-01-01"},
                    {"limits":"invalid\nline"},{"method":"a"*641}]:
            with self.assertRaises(ValueError):
                box.stage([self.candidate(**bad)])
        with self.assertRaises(ValueError):
            box.stage([self.candidate()]*4)
        self.assertFalse(box.path.exists())
        item = box.stage([self.candidate()])[0]
        self.assertTrue(item["added"])
        self.assertFalse(box.stage([self.candidate()])[0]["added"])
        with self.assertRaises(ValueError):
            box.stage([self.candidate(key="lesson.other",title="新主题"),self.candidate(title="冲突草稿")])
        items = self.request("GET","/api/reflections")["items"]
        self.assertEqual(len(items),1)
        self.assertNotIn("路径错误",str(items))
        self.assertFalse(self.client.calls)
        self.assertEqual(self.request("GET","/api/classes")["pending"],1)
        self.assertEqual([c[0] for c in self.client.calls],["classes","capabilities"])

    def test_reflection_approval_and_replay(self):
        uid = self.http.inbox.stage([self.candidate()])[0]["id"]
        url = "/api/reflections/"+uid
        self.request("GET",url,expected=403,headers={})
        self.request("POST",url+"/approve",{},expected=400)
        self.request("POST",url+"/approve",{"confirmed":True},expected=403,headers={})
        view = self.request("GET",url)
        self.assertFalse(view["blocked"])
        self.assertEqual([c[0] for c in self.client.calls],["index"])
        self.request("POST",url+"/approve",{"confirmed":True,"preview_id":"f"*64},409)
        args = {"confirmed":True,"preview_id":view["preview_id"]}
        self.request("POST",url+"/approve",{**args,"text":"replace"},400)
        self.client.identity = ("reader","reader")
        self.request("POST",url+"/approve",args,403)
        self.assertEqual(self.http.inbox.count(),1)
        self.client.identity = ("codex","writer")
        result = self.request("POST",url+"/approve",args)["result"]
        self.assertEqual(result["version"],1)
        self.assertEqual(result["item"]["tier"],"warm")
        self.assertEqual(result["item"]["review_after"],(reflection.today()+dt.timedelta(days=90)).isoformat())
        self.assertEqual(result["item"]["last_verified_at"],"")
        self.assertEqual(self.client.calls[-1][1]["expected_version"],0)
        self.assertEqual(self.http.inbox.count(),0)
        self.request("POST",url+"/approve",args,409)
        self.assertEqual(sum(t=="upsert" for t,_ in self.client.calls),1)

    def test_reflection_collision_expiry_and_dismiss(self):
        self.create("lesson.build", expires_at="2001-01-01",tier="temp")
        self.create("lesson.other",title="相同标题")
        self.client.calls.clear()
        for i,fields in enumerate([{}, {"key":"lesson.absent","base_id":2,"base_version":1},
                                   {"key":"lesson.other"},{"key":"lesson.test","title":"相同标题"}]):
            uid = self.http.inbox.stage([self.candidate(**fields)])[0]["id"]
            url = "/api/reflections/"+uid
            view = self.request("GET",url)
            self.assertTrue(view["blocked"])
            self.request("POST",url+"/approve",{"confirmed":True,"preview_id":view["preview_id"]},409)
            self.request("POST",url+"/dismiss",{"confirmed":True})
        self.assertEqual(self.http.inbox.count(),0)
        self.assertTrue(all(t=="index" for t,_ in self.client.calls))

    def test_reflection_revision_uses_patch_and_rechecks_version(self):
        old = self.create("lesson.build",tier="core",tags="original",review_after="2099-02-10")
        def prepare(version):
            proposal = self.candidate(base_id=old["id"],base_version=version)
            url = "/api/reflections/"+self.http.inbox.stage([proposal])[0]["id"]
            report = self.request("GET",url)
            self.assertEqual(report["existing"]["version"],version)
            return url, {"confirmed":True,"preview_id":report["preview_id"]}
        url,args = prepare(1)
        self.request("PUT","/api/memories/1",{"version":1,"text":"新版本"})
        self.request("POST",url+"/approve",args,409)
        self.assertEqual(self.http.inbox.count(),1)
        self.request("POST",url+"/dismiss",{"confirmed":True})
        url,args = prepare(2)
        saved = self.request("POST",url+"/approve",args)["result"]["item"]
        self.assertEqual((saved["version"],saved["tier"],saved["review_after"]),(3,"core","2099-02-10"))
        self.assertIn("original",saved["tags"])
        tool, payload = self.client.calls[-1]
        self.assertEqual(tool,"patch")
        self.assertEqual(set(payload),{"memory_id","expected_version","title","tags","text"})
        self.assertEqual(payload["expected_version"],2)

    def test_reflection_map_reports_missing_rules_and_dynamic_classes(self):
        self.create("new_domain.one")
        for name in reflection.CLIENTS.values():
            path=self.directory/name
            path.parent.mkdir(parents=True,exist_ok=True)
            content="## 共享记忆库\n"+"".join("- \x60"+key+".*\x60\n" for key in reflection.REQUIRED)
            path.write_text(content+"<!-- reflection:v2.6 -->lesson. expected_version<!-- /reflection -->\n"
                            +"## Other\n- \x60private.*\x60\n",encoding="utf-8")
        report = self.request("GET","/api/classes")["map"]
        self.assertTrue(report["consistent"])
        self.assertNotIn("private",str(report))
        self.assertEqual(report["dynamic"],["new_domain"])
        path.write_text(path.read_text(encoding="utf-8").replace("meta.*","").replace("expected_version","expected_version 2"),encoding="utf-8")
        report = reflection.map_report(self.directory)
        self.assertFalse(report["consistent"])
        self.assertTrue(report["drift"])
        self.assertEqual(report["clients"][-1]["missing"],["meta"])

        custom_env = {
            "MEM_PANEL_CLIENT_RULES": "Alpha=.alpha/rules.md,Escape=../escape.md",
            "MEM_PANEL_REQUIRED_CLASSES": "meta,lesson",
        }
        alpha = self.directory / ".alpha" / "rules.md"
        alpha.parent.mkdir(parents=True, exist_ok=True)
        alpha.write_text("## 共享记忆\n- `meta.*`\n- `lesson.*`\n"
                         "<!-- reflection:v2.6 -->lesson. expected_version<!-- /reflection -->\n",
                         encoding="utf-8")
        custom_report = reflection.map_report(self.directory, env=custom_env)
        self.assertEqual([c["name"] for c in custom_report["clients"]], ["Alpha"])
        self.assertTrue(custom_report["consistent"])

    def test_sensitive_write_is_not_echoed(self):
        body = {"key": "node.example", "text": "密码 DemoExample123"}
        result = self.request("POST", "/api/memories", body, expected=422)
        self.assertNotIn("DemoExample123", str(result))
        self.assertIn("凭据", str(result))
        self.assertEqual(self.request("GET", "/api/classes")["total_items"], 0)

    def test_tree_loads_only_the_selected_branch_and_body(self):
        one = self.create("project.first",title="第一项")
        self.create("study.hidden",title="另一类")
        self.create("project.old",tier="temp",expires_at="2001-02-03")
        self.client.calls.clear()
        root = self.request("GET","/api/classes")
        self.assertEqual(root["total_items"],2)
        self.assertEqual(root["capabilities"]["role"],"admin")
        self.assertEqual([name for name,_ in self.client.calls],["classes","capabilities"])
        self.assertEqual(set(root["classes"][0]),{"class","prefix","count"})
        self.assertNotIn("正文",str(root))
        self.assertNotIn("第一项",str(root))
        items = self.request("GET","/api/index?prefix=project.")["items"]
        self.assertEqual([r["id"] for r in items],[one["id"]])
        self.assertEqual(self.client.calls[-1],("index",{"prefix":"project.","include_expired":False}))
        self.assertTrue(all("text" not in r and "snippet" not in r for r in items))
        self.assertEqual(items[0]["title"],"第一项")
        detail = self.request("GET","/api/memories/1")["item"]
        self.assertEqual(detail,one)
        self.assertEqual(self.client.calls[-1],("get",{"memory_id":1,"include_expired":False}))
        self.assertEqual([m for m,_ in self.client.calls],["classes","capabilities","index","get"])
        self.assertEqual(len(self.request("GET","/api/index?prefix=project.&include_expired=1")["items"]),2)
        self.request("GET","/api/memories/3",expected=410)
        self.assertTrue(self.request("GET","/api/memories/3?include_expired=1")["item"]["expired"])
        hits = self.request("GET","/api/search?q=project")["items"]
        self.assertEqual(len(hits),1)
        self.assertEqual(self.client.calls[-1][1]["detail"],"summary")
        self.assertFalse({"snippet","text"} & hits[0].keys())
        self.assertNotIn("list_page",[m for m,_ in self.client.calls])

    def test_tree_projection_rejects_extra_fields_and_invalid_routes(self):
        self.request("GET","/api/index",expected=400)
        self.request("GET","/api/index?prefix=.",expected=400)
        self.request("GET","/api/search?q=",expected=400)
        self.request("GET","/api/classes",headers={},expected=403)
        self.request("GET","/api/memories/1",headers={},expected=403)
        self.assertFalse(self.client.calls)
        raw={"id":3,"version":1,"key":"project.foo","title":"Title","text":"body","snippet":"body"}
        with patch.object(self.client,"call_tool",return_value={"items":[raw],"count":1}):
            result=self.request("GET","/api/index?prefix=project.")
            self.assertNotIn("body",str(result))
            self.request("GET","/api/index?prefix=study.",expected=502)
        with patch.object(self.client,"call_tool",return_value={"ok":True,"item":raw}):
            self.request("GET","/api/memories/2",expected=502)

    def test_tree_uses_dynamic_classes_and_preserves_legacy_orphans(self):
        self.create("new_domain.alpha")
        with service.db(True) as db:
            db.execute("INSERT INTO memories(key,title,text) VALUES ('','旧条目','private text')")
        root=self.request("GET","/api/classes")
        self.assertEqual(root["total_items"],2)
        self.assertEqual({g["class"] for g in root["classes"]},{"new_domain","unclassified"})
        rows=self.request("GET","/api/index?prefix=unclassified.")["items"]
        self.assertEqual([r["title"] for r in rows],["旧条目"])
        self.assertNotIn("private text",str(rows))

    @patch.object(service, "today", return_value="2026-12-31")
    def test_reminders_lazy_filtered_directory_and_refresh(self, clock):
        one = self.create("study.review", title="复查", review_after="2026-12-31")
        two = self.create("study.expiry", title="到期", expires_at="2027-01-07", review_after="2027-01-01")
        self.create("study.old", title="已过期", expires_at="2026-12-30", review_after="2026-12-29")
        self.client.calls.clear()
        root = self.request("GET", "/api/classes?include_expired=1")
        self.assertEqual([n for n, _ in self.client.calls], ["classes", "capabilities"])
        self.assertEqual(root["total_items"], 3)
        self.assertEqual(root["reminders"], dict(as_of="2026-12-31", days=7, review_due=1, expiring=1, review_soon=1))
        self.assertNotIn("study.review", str(root))
        self.assertNotIn("items", self.request("GET", "/api/reminders"))
        for kind, record in (("review_due", one), ("expiring", two), ("review_soon", two)):
            self.client.calls.clear()
            result = self.request("GET", "/api/reminders?kind=" + kind)
            self.assertEqual(self.client.calls, [("index", {"reminder": kind})])
            self.assertEqual(result["reminders"], root["reminders"])
            self.assertEqual([r["id"] for r in result["items"]], [record["id"]])
            row = result["items"][0]
            self.assertEqual(row["review_after"], record["review_after"])
            self.assertEqual(row["version"], record["version"])
            self.assertFalse({"text", "snippet"} & row.keys())
        clock.return_value = "2027-01-01"
        updated = self.request("GET", "/api/reminders?kind=review_soon")
        self.assertEqual(updated["items"], [])
        self.assertEqual(updated["reminders"]["review_due"], 2)

    def test_original_v23_checked_only_on_explicit_request(self):
        day = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).date()
        one = self.create("study.due", title="复查", review_after=day.isoformat())
        two = self.create("study.expiry", title="到期", expires_at=(day + dt.timedelta(days=7)).isoformat())
        self.create("study.future", title="稍后", expires_at=(day + dt.timedelta(days=8)).isoformat())
        current = self.client.call_tool

        def old_service(name, args=None):
            self.assertNotIn("reminder", args or {})
            data = current(name, args)
            data.pop("reminders", None)
            for row in data.get("items", ()):
                row.pop("review_after", None)
                row.update(text="private", snippet="private")
            return data

        self.client.calls.clear()
        with patch.object(self.client, "call_tool", side_effect=old_service):
            self.assertIsNone(self.request("GET", "/api/classes")["reminders"])
            self.assertEqual([n for n, _ in self.client.calls], ["classes", "capabilities"])
            self.client.calls.clear()
            summary = self.request("GET", "/api/reminders")
            self.assertNotIn("items", summary)
            self.assertEqual(summary["reminders"], dict(as_of=day.isoformat(), days=7, review_due=1,
                                                         expiring=1, review_soon=None))
            for kind, record in (("review_due", one), ("expiring", two)):
                result = self.request("GET", "/api/reminders?kind=" + kind)
                self.assertNotIn("private", str(result))
                self.assertEqual([r["id"] for r in result["items"]], [record["id"]])
            self.request("GET", "/api/reminders?kind=review_soon", expected=422)
            self.assertEqual(self.client.calls, [("index", {"include_expired": False})] * 3)

    def test_reminders_reject_bad_requests_and_inconsistent_rows(self):
        self.request("GET", "/api/reminders", expected=403, headers={})
        self.request("GET", "/api/reminders?kind=other", expected=400)
        self.request("GET", "/api/reminders?kind=expiring&kind=review_due", expected=400)
        self.assertEqual(self.client.calls, [])
        self.create("study.due", review_after="2001-01-01")
        summary = self.request("GET", "/api/classes")["reminders"]
        self.client.identity = None
        self.request("GET", "/api/reminders?kind=review_due", expected=401)
        raw = dict(id=1, version=1, title="Title", key="study.due", text="private", snippet="private",
                   review_due=True, review_after="2001-01-01", expires_at="")
        feed = dict(count=1, items=[raw], schema_version="2.3", reminders={**summary, "secret": "private"})
        with patch.object(self.client, "call_tool", return_value=feed):
            path = "/api/reminders?kind=review_due"
            self.assertNotIn("private", str(self.request("GET", path)))
            for field, value in (("version", 0), ("review_after", "2099-12-31"), ("expires_at", "2000-01-01")):
                with patch.dict(raw, {field: value}):
                    self.request("GET", path, expected=502)
            for field, value in (("review_due", 0), ("expiring", False), ("as_of", "2000-02-31")):
                with patch.dict(feed["reminders"], {field: value}):
                    self.request("GET", path, expected=502)
            with patch.dict(feed, {"schema_version": "2.2"}):
                self.request("GET", path, expected=502)

    def test_preview_must_match_cleanup(self):
        old = self.create(tier="temp",expires_at="2000-01-01")
        preview = self.request("POST", "/api/compact", {"dry_run":True})["result"]
        self.assertEqual(preview["expired_count"],1)
        self.request("POST", "/api/compact", {"dry_run":False},409)
        if not preview.get("preview_id"):
            # An older v2.3 backend cannot validate a selection. The adapter must refuse.
            self.request("POST", "/api/compact", {"dry_run":False,"preview_id":"0"*64},409)
            self.assertEqual(self.request("GET","/api/memories")["items"][0]["id"],old["id"])
            return
        self.request("PUT", "/api/memories/1", {"version":old["version"],"expires_at":"2099-01-01"})
        self.request("POST", "/api/compact", {"dry_run":False,"preview_id":preview["preview_id"]},409)
        self.assertEqual(self.request("GET","/api/memories")["items"][0]["id"],old["id"])

    def test_preserve_metadata_and_rejected_changes(self):
        old = self.create(key="projects.demo", title="独立标题", tier="core",
                          tags=["A", "a", "B"], last_verified_at="2020-01-01", review_after="2021-01-01")
        self.assertEqual((old["key"], old["source"]), ("project.demo", "memorypanel"))
        self.request("POST", "/api/memories", {"key": "proj.demo", "text": "撞键"}, 409)
        self.request("PUT", "/api/memories/1", {"key": "", "text": "清空键", "version": 1}, 409)
        self.request("PUT", "/api/memories/1", {"version": 1, "text": "a" * 3501}, 400)
        self.request("PUT", "/api/memories/1", {"version": 1, "tier": "temp"}, 400)
        self.request("PUT", "/api/memories/1", {"text": "未传版本"}, 400)
        self.assertEqual(self.request("GET", "/api/memories")["items"], [old])
        updated = self.request("PUT", "/api/memories/1",
                               {"text": "更新", "source": "fake", "version": 1})["result"]["item"]
        self.assertEqual(updated["version"], 2)
        for field in ("title", "source", "tier", "key", "tags", "last_verified_at", "review_after"):
            self.assertEqual(updated[field], old[field])
        self.assertFalse({"remember", "forget"} & {n for n, _ in self.client.calls})

    def test_concurrent_change_after_get(self):
        self.create()

        def race(name, args):
            if name == "patch":
                self.client.before = None
                service.patch(1, 1, text="other commit")

        self.client.before = race
        conflict = self.request("PUT", "/api/memories/1", {"version": 1, "text": "stale"}, 409)
        self.assertNotIn("other commit", str(conflict))
        self.assertEqual(self.request("GET", "/api/memories")["items"][0]["text"], "other commit")

    def test_rename_history_trash_and_reuse(self):
        self.create()
        self.create(key="project.other")
        self.request("POST", "/api/memories/1/rename", {"version": 1, "new_key": "proj.other"}, 409)
        self.request("POST", "/api/memories/1/rename", {"version": 1, "new_key": "test.second"})
        history = self.request("GET", "/api/memories/1/history")
        self.assertEqual(history["items"][0]["key"], "test.first")
        self.request("POST", "/api/memories/1/restore", {"version": 2, "target_version": 1})
        self.request("DELETE", "/api/memories/1", {"version": 2}, 409)
        self.request("DELETE", "/api/memories/1", {"version": 3})
        self.assertEqual(self.request("GET", "/api/trash")["items"][0]["version"], 4)
        self.create()
        self.request("POST", "/api/memories/1/restore", {"version": 4}, 409)
        self.request("POST", "/api/memories/1/restore", {"version": 4, "new_key": "test.safe"})
        self.assertEqual(self.request("GET", "/api/trash")["items"], [])
        self.assertEqual(len(self.request("GET", "/api/export")["items"]), 3)

    def test_complete_export_and_inconsistent_snapshot(self):
        self.create(tier="temp", expires_at="2000-01-01")
        with service.db(True) as db:
            db.executemany("INSERT INTO memories(key,text) VALUES (?,?)",
                           [(f"test.item_{i}", str(i)) for i in range(505)])
        export = self.request("GET", "/api/export")
        self.assertEqual(len(export["items"]), 506)
        self.assertTrue(export["complete"] and export["items"][0]["expired"])
        self.assertEqual(export["stats"]["revision"], export["revision"])

        def race(name, args):
            if name == "list_page" and args["after_id"] > 0:
                self.client.before = None
                service.patch(1, 1, text="changes the revision without changing the count")

        self.client.before = race
        self.request("GET", "/api/export", expected=409)
        self.client.legacy = True
        legacy = self.request("GET", "/api/memories")
        self.assertTrue(legacy["readOnly"])
        self.assertFalse(legacy["complete"])
        self.request("GET", "/api/export", expected=409)
        self.request("POST", "/api/memories", {"key": "test.legacy", "text": "wrong"}, 403)

    def test_administration_requires_dedicated_identity(self):
        self.create()
        self.client.config.panel = False
        self.request("GET", "/api/trash", expected=403)
        self.client.config.panel = True
        self.client.identity = ("other", "admin")
        self.request("GET", "/api/memories/1/history", expected=403)
        self.client.identity = ("writer", "writer")
        self.request("PUT", "/api/memories/1", {"version": 1, "text": "ok"})
        self.request("DELETE", "/api/memories/1", {"version": 2}, 403)
        self.request("POST", "/api/compact", {"dry_run": False}, 403)
        self.client.config.headers.clear()
        self.request("PUT", "/api/memories/1", {"version": 2, "text": "wrong"}, 403)
        self.client.identity = ("reader", "reader")
        self.request("POST", "/api/memories", {"key": "test.reader", "text": "wrong"}, 403)

    def test_local_entry_static_files_and_request_source(self):
        self.assertEqual(self.request("GET", "/api/ping", headers={})["app"], "MemoryPanel")
        for path in ("/", "/app.js", "/styles.css", "/tree.js", "/tree.css", "/redactor.js", "/reflection.css","/reflection.js"):
            self.assertTrue(self.request("GET", path, headers={}))
        self.request("GET","/reflection.py",expected=404,headers={})
        self.request("GET", "/.env.local", expected=404, headers={})
        self.request("GET", "/api/export", expected=403, headers={})
        self.request("GET", "/api/trash", expected=403, headers={"Host": "example.invalid"})
        self.request("POST", "/api/compact", expected=403, headers={"X-Memory-Panel": "1"})
        self.request("POST", "/api/compact", expected=403,
                     headers={"X-Memory-Panel": "1", "Origin": "https://example.invalid"})
        self.assertFalse(self.client.calls)
        with self.assertRaises(ValueError):
            MemoryPanelServer(("0.0.0.0", 0), self.client)

    def test_config_precedence_and_incomplete_pair(self):
        settings = self.directory / ".env.local"
        with patch.dict(os.environ, {"MEM_MCP_URL": "http://127.0.0.1/ordinary"}, clear=True):
            settings.write_text("MEM_PANEL_MCP_AUTH=mock\n", encoding="utf-8")
            with self.assertRaises(McpError):
                discover_mcp_config(self.directory)
            settings.write_text("MEM_PANEL_MCP_AUTH=mock\nMEM_PANEL_MCP_URL=http://127.0.0.1/panel\n",
                                encoding="utf-8-sig")
            config = discover_mcp_config(self.directory)
            self.assertTrue(config.panel and config.authenticated)
            self.assertEqual(config.url, "http://127.0.0.1/panel")


if __name__ == "__main__":
    unittest.main()
