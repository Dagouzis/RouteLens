"""Offline ASGI integration check with the server's existing SDK, no network."""
import asyncio
import datetime as dt
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import server as s


class ConfigTests(unittest.TestCase):
    def test_deny_empty_credentials(self):
        with patch.dict(os.environ,{},clear=True):
            self.assertRaises(RuntimeError,s.load_clients)


@unittest.skipUnless(importlib.util.find_spec("mcp"),"requires deployment venv")
class TransportTests(unittest.TestCase):
    def test_transport(self):
        import httpx
        with tempfile.TemporaryDirectory() as folder, patch.object(s,"DB_PATH",folder+"/demo.sqlite"):
            clientfile=Path(folder)/"dummy.json"
            clientfile.write_text(json.dumps({"memorypanel":{"role":"admin","token":"a"*40},
                                             "codex":{"role":"writer","token":"b"*40}}))
            clientfile.chmod(0o600)
            expiry=dt.datetime.now(dt.timezone.utc)+dt.timedelta(minutes=1)
            with patch.dict(os.environ,{"MEM_CLIENTS_FILE":str(clientfile),"MEM_TOKEN":"old","MEM_LEGACY_UNTIL":expiry.isoformat(),
                                        "MEM_ALLOWED_HOSTS":"localhost:8080"}):
                s.migrate()
                app=s.make_app()
                async def check():
                    q=asyncio.Queue()
                    status=asyncio.Queue()
                    await q.put({"type":"lifespan.startup"})
                    worker=asyncio.create_task(app({"type":"lifespan","asgi":{"version":"3.0"}},q.get,status.put))
                    self.assertEqual((await asyncio.wait_for(status.get(),5))["type"],"lifespan.startup.complete")
                    try:
                        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),base_url="http://localhost:8080") as c:
                            self.assertEqual((await c.post("/mcp",json={})).status_code,401)
                            sid=None
                            token="b"*40
                            async def rpc(method,params):
                                nonlocal sid
                                hdr={"Authorization":"Bearer "+token,"Accept":"application/json, text/event-stream"}
                                if sid:
                                    hdr["mcp-session-id"]=sid
                                req={"jsonrpc":"2.0","method":method,"params":params}
                                if not method.startswith("notifications"):
                                    req["id"]=1
                                resp=await c.post("/mcp",headers=hdr,json=req)
                                resp.raise_for_status()
                                sid=resp.headers.get("mcp-session-id",sid)
                                if resp.status_code==202:
                                    return
                                obj=json.loads(next(x[5:] for x in resp.text.splitlines() if x.startswith("data:")))
                                return obj["result"]
                            async def tool(name,**args):
                                res=await rpc("tools/call",{"name":name,"arguments":args})
                                return json.loads(res["content"][0]["text"])
                            await rpc("initialize",{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"local-test","version":"1"}})
                            await rpc("notifications/initialized",{})
                            defs=await rpc("tools/list",{})
                            self.assertIn("patch",{x["name"] for x in defs["tools"]})
                            self.assertEqual((await tool("capabilities"))["role"],"writer")
                            row=await tool("upsert",key="project.demo",text="demo",source="someone")
                            self.assertEqual(row["item"]["source"],"codex")
                            self.assertTrue((await tool("capabilities"))["credential_guard"])
                            self.assertEqual((await tool("classes"))["reminders"]["review_due"],0)
                            changed=await tool("patch",memory_id=row["id"],expected_version=1,review_after=s.today())
                            self.assertTrue(changed["ok"])
                            self.assertEqual((await tool("classes"))["reminders"]["review_due"],1)
                            directory=await tool("index",reminder="review_due")
                            self.assertEqual(directory["items"][0]["id"],row["id"])
                            self.assertNotIn("text",directory["items"][0])
                            denied=await tool("patch",memory_id=row["id"],expected_version=2,text="密码 DemoExample42")
                            self.assertEqual(denied["error"],"credential_detected")
                            self.assertNotIn("DemoExample42",str(denied))
                            self.assertEqual((await tool("get",memory_id=row["id"]))["item"]["text"],"demo")
                            self.assertEqual((await tool("forget",memory_id=row["id"],expected_version=1))["error"],"forbidden")
                            token="a"*40
                            self.assertEqual((await tool("capabilities"))["role"],"admin")
                            token="old"
                            self.assertEqual((await tool("capabilities"))["role"],"reader")
                            self.assertEqual((await tool("compact",dry_run=False))["error"],"forbidden")
                    finally:
                        await q.put({"type":"lifespan.shutdown"})
                        await asyncio.wait_for(worker,5)
                asyncio.run(asyncio.wait_for(check(),20))


if __name__=="__main__":
    unittest.main()
