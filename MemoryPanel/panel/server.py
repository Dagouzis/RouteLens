"""Local web server for MemoryPanel (MCP shared-memory visual dashboard).

Binds strictly to 127.0.0.1 and proxies requests to the configured shared-memory
MCP server without ever exposing bearer credentials to the browser.
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import pathlib
import re
import socket
import sqlite3
import sys
import threading
import time
import urllib.parse
import urllib.request
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

from mcp_client import McpError, SharedMemoryClient, _load_dotenv_file
from reflection import local_inbox, map_report

BASE_DIR = pathlib.Path(__file__).resolve().parent
WEB_DIR = BASE_DIR / "web"
DEFAULT_PORT = 18765
APP_SIGNATURE = "MemoryPanel"
PANEL_VERSION = "2.6"
STATIC_ASSETS = frozenset({"index.html", "app.js", "tree.js", "tree.css", "redactor.js", "styles.css",
                           "reflection.css", "reflection.js"})


def _normalize_tags(raw: Any) -> str:
    if isinstance(raw, list):
        parts = [str(x).strip() for x in raw if str(x).strip()]
    else:
        parts = [x.strip() for x in str(raw or "").replace("，", ",").split(",") if x.strip()]
    seen: set[str] = set()
    unique: list[str] = []
    for tag in parts:
        key = tag.lower()
        if key not in seen:
            seen.add(key)
            unique.append(tag)
    return ",".join(unique)


class MemoryPanelServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], client: SharedMemoryClient):
        if server_address[0] not in ("127.0.0.1", "localhost"):
            raise ValueError("面板仅允许在本机环回地址运行。")
        self.mcp_client = client
        self.panel_env = {**_load_dotenv_file(client.base_dir / ".env.local"), **os.environ}
        self.inbox = local_inbox(client.base_dir, self.panel_env)
        self.rule_home = pathlib.Path.home() if client.base_dir == BASE_DIR else client.base_dir
        super().__init__(("127.0.0.1", server_address[1]), MemoryPanelHandler)


class MemoryPanelHandler(BaseHTTPRequestHandler):
    server: MemoryPanelServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:
        # Avoid query strings, request bodies, remote data and credentials in logs.
        if sys.stdout:
            sys.stdout.write(f"[{time.strftime('%H:%M:%S')}] MemoryPanel {self.command}\n")
            sys.stdout.flush()

    def _send_json(self, payload: Any, status: int = 200) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Memory-Panel-App", APP_SIGNATURE)
        self.end_headers()
        self.wfile.write(data)

    def _send_error_json(self, message: str, status: int = 400) -> None:
        self._send_json({"ok": False, "error": message}, status=status)

    def _read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length == 0:
            return {}
        if length < 0 or length > 2 * 1024 * 1024:
            raise McpError("请求体大小无效。", 413)
        if self.headers.get_content_type() != "application/json":
            raise McpError("请以 JSON 格式提交。", 415)
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        if not isinstance(body, dict):
            raise McpError("请求体必须是 JSON 对象。", 400)
        return body

    def _verify_local(self, path: str) -> bool:
        port = self.server.server_port
        host = self.headers.get("Host", "").lower()
        if (len(self.headers.get_all("Host", [])) != 1
                or host not in (f"127.0.0.1:{port}", f"localhost:{port}")):
            return False
        origin = self.headers.get("Origin")
        if len(self.headers.get_all("Origin", [])) > 1 or (origin and origin.lower() != f"http://{host}"):
            return False
        if self.command == "GET" and (path == "/api/ping" or not path.startswith("/api/")):
            return True
        if self.headers.get("Sec-Fetch-Site", "same-origin") != "same-origin":
            return False
        return self.headers.get("X-Memory-Panel") == "1" and (self.command == "GET" or bool(origin))

    def _serve_static(self, rel_path: str) -> None:
        clean = rel_path.lstrip("/") or "index.html"
        if clean not in STATIC_ASSETS:
            self._send_error_json("页面资源不存在", status=404)
            return
        target = (WEB_DIR / clean).resolve()
        if not target.is_relative_to(WEB_DIR.resolve()) or not target.is_file():
            self._send_error_json("页面资源不存在", status=404)
            return
        ctype = mimetypes.guess_type(str(target))[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
            ctype += "; charset=utf-8"
        content = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none';",
        )
        self.end_headers()
        self.wfile.write(content)

    def _get(self, path: str, qs: dict[str, list[str]]) -> None:
        client = self.server.mcp_client
        include_expired = qs.get("include_expired") == ["1"]
        if path == "/api/ping":
            self._send_json({"ok": True, "app": APP_SIGNATURE, "version": PANEL_VERSION})
        elif path == "/api/classes":
            root = client.tree_root(include_expired)
            try:
                pending = self.server.inbox.count()
            except (ValueError, OSError, sqlite3.Error):
                pending = None
            self._send_json({"ok": True, **root, "pending": pending,
                             "map": map_report(self.server.rule_home, root["classes"], env=self.server.panel_env)})
        elif path == "/api/reflections":
            self._send_json({"ok": True, "items": self.server.inbox.listing()})
        elif match := re.fullmatch(r"/api/reflections/([0-9a-f]{32})", path):
            self._send_json({"ok":True, **self.server.inbox.review(match[1],client)})
        elif path == "/api/reminders":
            kinds = qs.get("kind", [""])
            if len(kinds) != 1:
                raise McpError("一次只能选择一种提醒类型。", 400)
            self._send_json({"ok": True, **client.tree_reminders(kinds[0])})
        elif path == "/api/index":
            prefix = qs.get("prefix", [""])[0].strip()
            self._send_json({"ok": True, "items": client.tree_index(prefix, include_expired)})
        elif path == "/api/search":
            self._send_json({"ok": True, "items": client.tree_search(qs.get("q", [""])[0], include_expired)})
        elif match := re.fullmatch(r"/api/memories/([1-9][0-9]*)", path):
            self._send_json({"ok": True, "item": client.tree_item(int(match[1]), include_expired)})
        elif path == "/api/health":
            self._send_json(client.health())
        elif path in ("/api/memories", "/api/trash", "/api/export"):
            query = (qs.get("q") or [""])[0].strip()
            mode = (qs.get("mode") or [""])[0]
            if path == "/api/memories" and query and mode == "remote":
                limit = int((qs.get("limit") or ["100"])[0])
                payload = {"items": client.search_memories(query, limit), "stats": client.get_stats()}
            else:
                payload = client.list_memories(deleted=path == "/api/trash", export=path == "/api/export")
            self._send_json({"ok": True, **payload, "fetchedAt": time.strftime("%Y-%m-%d %H:%M:%S")})
        elif match := re.fullmatch(r"/api/memories/([1-9][0-9]*)/history", path):
            self._send_json(client.history(int(match[1])))
        elif path.startswith("/api/"):
            self._send_error_json("未知 API 路由", status=404)
        else:
            self._serve_static(path)

    @staticmethod
    def _edit_values(body: dict[str, Any]) -> dict[str, str]:
        # Absent fields must remain absent. Empty values are explicit changes.
        fields = {k: body[k] for k in (
            "title", "text", "tags", "tier", "expires_at", "last_verified_at", "review_after",
        ) if k in body}
        if "tags" in fields:
            tags = fields["tags"]
            if not (isinstance(tags, str) or (isinstance(tags, list) and all(isinstance(t, str) for t in tags))):
                raise McpError("请用字符串或字符串数组提交标签。", 400)
            fields["tags"] = _normalize_tags(tags)
        return fields

    def _mutate(self, path: str, body: dict[str, Any]) -> None:
        client = self.server.mcp_client
        method = self.command
        status = 200
        if path == "/api/config/reload" and method == "POST":
            client.reload_config()
            self._send_json(client.health())
            return
        if method == "POST" and (match := re.fullmatch(r"/api/reflections/([0-9a-f]{32})/(approve|dismiss)", path)):
            if body.get("confirmed") is not True or set(body) - {"confirmed","preview_id"}:
                raise McpError("请在面板内确认本次操作。",400)
            result = self.server.inbox.review(match[1],client,match[2],body.get("preview_id"))
        elif path == "/api/compact" and method == "POST":
            dry_run = body.get("dry_run", True)
            if type(dry_run) is not bool:
                raise McpError("dry_run 必须是布尔值。", 400)
            result = client.compact(dry_run=dry_run, preview_id=body.get("preview_id",""))
        elif path == "/api/memories" and method == "POST":
            result = client.create_memory(body.get("key", ""), **self._edit_values(body))
            status = 201
        elif match := re.fullmatch(r"/api/memories/([1-9][0-9]*)(?:/(rename|restore))?", path):
            memory_id, op = int(match[1]), match[2]
            version = body.get("version")
            if method == "PUT" and op is None:
                result = client.update_memory(memory_id, version, key=body.get("key"), **self._edit_values(body))
            elif method == "DELETE" and op is None:
                result = client.forget(memory_id, version)
            elif method == "POST" and op == "rename":
                result = client.rename(memory_id, version, body.get("new_key", ""))
            elif method == "POST" and op == "restore":
                result = client.restore(memory_id, version, body.get("target_version", 0), body.get("new_key"))
            else:
                raise McpError("请检查请求方法。", 405)
        else:
            raise McpError("未知 API 路由。", 404)
        if not isinstance(result, dict) or result.get("ok") is not True:
            raise McpError("服务未确认写入，请先刷新核实。")
        self._send_json({"ok": True, "result": result}, status=status)

    def _handle(self) -> None:
        try:
            parsed = urllib.parse.urlparse(self.path)
            if not self._verify_local(parsed.path):
                raise McpError("拒绝非本机请求。", 403)
            if self.command == "GET":
                self._get(parsed.path, urllib.parse.parse_qs(parsed.query))
            else:
                self._mutate(parsed.path, self._read_json_body())
        except McpError as exc:
            self._send_error_json(str(exc), status=exc.status_code)
        except ValueError:
            self._send_error_json("请求参数或数据格式有误，请检查后重试。")
        except (ConnectionResetError, BrokenPipeError):
            pass
        except Exception:
            self._send_error_json("面板请求失败，请检查本地配置并刷新确认。", status=500)

    do_GET = do_POST = do_PUT = do_DELETE = _handle


def _is_existing_panel(host: str, port: int) -> bool:
    try:
        req = urllib.request.Request(f"http://{host}:{port}/api/ping", method="GET")
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
            return bool(data.get("ok") and data.get("app") == APP_SIGNATURE)
    except Exception:
        return False


def _pick_port(host: str, preferred: int) -> tuple[int, bool]:
    """Return (port, already_running)."""
    if _is_existing_panel(host, preferred):
        return preferred, True

    for candidate in range(preferred, preferred + 20):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                sock.bind((host, candidate))
                return candidate, False
            except OSError:
                if _is_existing_panel(host, candidate):
                    return candidate, True
                continue
    raise RuntimeError(f"端口 {preferred}-{preferred + 19} 均不可用")


def main() -> int:
    parser = argparse.ArgumentParser(description="MemoryPanel - MCP 共享记忆库本地可视化面板")
    parser.add_argument("--host", default="127.0.0.1", help="监听地址（默认 127.0.0.1）")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"监听端口（默认 {DEFAULT_PORT}）")
    parser.add_argument("--no-browser", action="store_true", help="启动后不自动打开浏览器")
    args = parser.parse_args()

    host = args.host.strip() or "127.0.0.1"
    if host not in ("127.0.0.1", "localhost"):
        parser.error("面板仅允许在本机环回地址运行。")
    port, already_running = _pick_port(host, args.port)
    url = f"http://{host}:{port}/"

    if already_running:
        print(f"MemoryPanel 已在运行：{url}")
        if not args.no_browser:
            webbrowser.open(url)
        return 0

    client = SharedMemoryClient(base_dir=BASE_DIR)
    try:
        cfg = client.config
        print(f"已加载配置来源：{cfg.source_label}")
        print(f"远端记忆接口：{cfg.safe_endpoint}")
    except McpError as exc:
        print(f"[警告] {exc}")

    httpd = MemoryPanelServer((host, port), client)
    print(f"MemoryPanel 本地服务已启动：{url}")
    print("按 Ctrl+C 停止服务。")

    if not args.no_browser:
        threading.Timer(0.35, lambda: webbrowser.open(url)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n正在关闭 MemoryPanel...")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
