"""Streamable HTTP client for shared-memory v2.3, with read-only v2.2 support.

Loads endpoint and authorization dynamically from environment variables,
local `.env.local` (gitignored), or Antigravity's `~/.gemini/config/mcp_config.json`.
No credentials or endpoints are hardcoded in source code.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import pathlib
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any


@dataclass
class McpConfig:
    url: str
    headers: dict[str, str]
    source_label: str
    server_key: str = "shared-memory"
    panel: bool = False

    @property
    def authenticated(self) -> bool:
        headers = [v.strip() for k, v in self.headers.items() if k.lower() == "authorization"]
        if len(headers) != 1:
            return False
        scheme, _, token = headers[0].partition(" ")
        return scheme.lower() == "bearer" and bool(token.strip()) and not any(c.isspace() for c in token)

    @property
    def safe_endpoint(self) -> str:
        parsed = urllib.parse.urlparse(self.url)
        if not parsed.scheme or not parsed.netloc:
            return "(invalid endpoint)"
        host = parsed.hostname or ""
        if ":" in host:
            host = f"[{host}]"
        return f"{parsed.scheme}://{host}" + (f":{parsed.port}" if parsed.port else "")


class McpError(RuntimeError):
    """Raised when communicating with the remote MCP server fails."""

    def __init__(self, message: str, status_code: int = 502):
        super().__init__(message)
        self.status_code = status_code


def _load_dotenv_file(path: pathlib.Path) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.is_file():
        return values
    for raw_line in path.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key:
            values[key] = val
    return values


def _extract_server_from_json(
    path: pathlib.Path, preferred_key: str = "shared-memory"
) -> tuple[str, dict[str, str], str] | None:
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None

    servers = data.get("mcpServers")
    if not isinstance(servers, dict):
        return None

    key = preferred_key
    entry = servers.get(key)
    if not isinstance(entry, dict) or not entry.get("url"):
        return None

    raw_headers = entry.get("headers") or {}
    headers = {str(k): str(v) for k, v in raw_headers.items()} if isinstance(raw_headers, dict) else {}
    return str(entry["url"]), headers, key


def discover_mcp_config(base_dir: pathlib.Path) -> McpConfig:
    """Only an explicit, paired .env.local configuration may grant admin access."""
    server_key = os.environ.get("MEM_MCP_SERVER_KEY", "shared-memory").strip() or "shared-memory"
    dotenv = _load_dotenv_file(base_dir / ".env.local")
    url = dotenv.get("MEM_PANEL_MCP_URL", "").strip()
    auth = (dotenv.get("MEM_PANEL_MCP_AUTH") or dotenv.get("MEM_PANEL_MCP_BEARER") or "").strip()
    if url or auth:
        if not (url and auth):
            raise McpError("请在 .env.local 同时设置 MEM_PANEL_MCP_URL 和 MEM_PANEL_MCP_AUTH。", 500)
        headers = {"Authorization": auth if auth.lower().startswith("bearer ") else f"Bearer {auth}"}
        return McpConfig(url, headers, "本地 .env.local（面板专用）", server_key, panel=True)

    # 1. Explicit environment variables
    env_url = os.environ.get("MEM_MCP_URL", "").strip()
    env_auth = os.environ.get("MEM_MCP_AUTH", "").strip() or os.environ.get("MEM_MCP_BEARER", "").strip()
    if env_url:
        headers: dict[str, str] = {}
        if env_auth:
            headers["Authorization"] = env_auth if env_auth.lower().startswith("bearer ") else f"Bearer {env_auth}"
        return McpConfig(url=env_url, headers=headers, source_label="环境变量 (MEM_MCP_URL)", server_key=server_key)

    # 2. Local gitignored `.env.local` in project folder
    if dotenv.get("MEM_MCP_URL"):
        headers = {}
        auth = dotenv.get("MEM_MCP_AUTH") or dotenv.get("MEM_MCP_BEARER") or ""
        if auth:
            headers["Authorization"] = auth if auth.lower().startswith("bearer ") else f"Bearer {auth}"
        return McpConfig(url=dotenv["MEM_MCP_URL"], headers=headers, source_label="本地 .env.local", server_key=server_key)

    # 3. Explicit config path or standard Antigravity global MCP config
    candidates: list[tuple[pathlib.Path, str]] = []
    explicit_cfg = os.environ.get("MEM_MCP_CONFIG_PATH", "").strip() or dotenv.get("MEM_MCP_CONFIG_PATH", "").strip()
    if explicit_cfg:
        candidates.append((pathlib.Path(explicit_cfg).expanduser(), "自定义 MCP 配置文件"))

    home = pathlib.Path.home()
    candidates.extend(
        [
            (home / ".gemini" / "config" / "mcp_config.json", "~/.gemini/config/mcp_config.json"),
            (home / ".gemini" / "antigravity" / "mcp_config.json", "~/.gemini/antigravity/mcp_config.json"),
        ]
    )

    for cfg_path, label in candidates:
        found = _extract_server_from_json(cfg_path, preferred_key=server_key)
        if found:
            url, headers, actual_key = found
            return McpConfig(url=url, headers=headers, source_label=label, server_key=actual_key)

    raise McpError(
        "未找到 shared-memory MCP 配置。请在项目目录下创建 .env.local 设置 MEM_PANEL_MCP_URL 与 MEM_PANEL_MCP_AUTH，"
        "或配置环境变量 MEM_MCP_URL / MEM_MCP_CONFIG_PATH。",
        status_code=500,
    )


def _parse_mcp_response(content_type: str, body: str) -> dict[str, Any]:
    ct = (content_type or "").lower()
    if "text/event-stream" in ct:
        messages: list[dict[str, Any]] = []
        normalized = body.replace("\r\n", "\n")
        for block in normalized.split("\n\n"):
            data_lines = [
                line[5:].lstrip()
                for line in block.split("\n")
                if line.startswith("data:")
            ]
            if not data_lines:
                continue
            payload_text = "\n".join(data_lines).strip()
            if not payload_text or payload_text == "[DONE]":
                continue
            try:
                parsed = json.loads(payload_text)
                if isinstance(parsed, dict):
                    messages.append(parsed)
            except json.JSONDecodeError:
                continue
        if not messages:
            raise McpError("远端 MCP SSE 响应无法解析。")
        for msg in reversed(messages):
            if "result" in msg or "error" in msg:
                return msg
        return messages[-1]

    if not body.strip():
        return {}
    try:
        parsed = json.loads(body)
        if isinstance(parsed, dict):
            return parsed
        return {"result": parsed}
    except json.JSONDecodeError as exc:
        raise McpError("远端 MCP 响应不是 JSON。") from exc


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_ERRORS = {
    "credential_detected": (422, "检测到疑似凭据或完整连接链接。请移除后重试，只保留用途与本地存档位置。"),
    "unauthorized": (401, "当前凭据无效，请检查本地配置。"),
    "constraint_conflict": (409, "写入与现有数据冲突，请刷新核对。"),
    "version_not_found": (404, "找不到指定版本，请重新读取历史。"),
    "tags_too_long": (400, "标签过长，请精简后保存。"),
    "query_too_long": (400, "检索条件过长，请缩短关键词。"),
    "database_error": (502, "数据库暂时不可用，请稍后刷新确认。"),
    "version_conflict": (409, "该记忆已被其他客户端修改，请保留草稿并刷新后合并。"),
    "key_exists": (409, "该键或其规范化形式已被占用，请换一个键或检查回收站。"),
    "snapshot_changed": (409, "读取期间记忆库发生变化，请重新同步。"),
    "preview_changed": (409, "待处理记录已变化，请重新体检后确认。"),
    "not_found": (404, "找不到该记忆或版本，请刷新。"),
    "expired": (410, "这条记忆已过期。开启「含过期」后可重新查看。"),
    "forbidden": (403, "当前凭据无权执行该操作。"),
    "permission_denied": (403, "当前凭据无权执行该操作。"),
    "invalid_key_format": (400, "主题键格式有误，请使用 类名.条目。"),
    "invalid_tier": (400, "分层有误，请选择 index、core、warm 或 temp。"),
    "invalid_reminder": (400, "请选择有效的提醒类型。"),
    "text_empty": (400, "正文不能为空。"),
    "text_too_long": (400, "正文超过长度上限，请精简后保存。"),
    "invalid_expires_at": (400, "请填写有效的到期日期，格式为 YYYY-MM-DD。"),
    "invalid_last_verified_at": (400, "请填写有效的核验日期。"),
    "invalid_review_after": (400, "请填写有效的复核日期。"),
    "expires_at_required": (400, "临时记忆必须填写到期日。"),
    "not_deleted": (409, "该记忆不在回收站，请刷新。"),
    "deleted": (409, "该记忆已移至回收站，请刷新。"),
    "no_changes": (400, "没有需要保存的变更。"),
}


def _checked_result(value: Any) -> Any:
    """MCP transport success does not imply a successful application operation."""
    if isinstance(value, dict) and (value.get("ok") is False or value.get("error")):
        code = str(value.get("error") or "")
        status, message = _ERRORS.get(code, (422, "记忆服务拒绝该操作，请检查输入和权限。"))
        raise McpError(message, status)
    return value


def _object(value: Any, *, success: bool = False) -> dict[str, Any]:
    value = _checked_result(value)
    if not isinstance(value, dict) or (success and value.get("ok") is not True):
        raise McpError("记忆服务返回的结果不完整，请刷新确认。")
    return value


def _positive(value: Any) -> bool:
    return type(value) is int and value > 0


_REMINDERS = ("review_due", "expiring", "review_soon")
_BEIJING = dt.timezone(dt.timedelta(hours=8))


def _iso_day(value: Any) -> dt.date:
    try:
        day = dt.date.fromisoformat(value)
        if day.isoformat() == value:
            return day
    except (TypeError, ValueError):
        pass
    raise McpError("提醒日期无效，请刷新核实。")


def _reminder_summary(data: dict[str, Any]) -> dict[str, Any] | None:
    if "reminders" not in data:
        return None  # Original v2.3. Do not fetch a directory until the user asks.
    raw = _object(data["reminders"])
    if (data.get("schema_version") != "2.3" or type(raw.get("days")) is not int or raw["days"] != 7
            or any(type(raw.get(k)) is not int or raw[k] < 0 for k in _REMINDERS)):
        raise McpError("提醒统计异常，请检查记忆服务版本。")
    _iso_day(raw.get("as_of"))
    return {k: raw[k] for k in (*_REMINDERS, "days", "as_of")}


def _reminder_groups(rows: list[dict[str, Any]], day: dt.date, native: bool) -> dict[str, list]:
    # The server's date is authoritative when available. Never request bodies for a missing date.
    groups = {k: [] for k in _REMINDERS}
    for row in rows:
        if type(row.get("review_due")) is not bool or not isinstance(row.get("expires_at"), str):
            raise McpError("目录缺少复查或到期信息，请检查服务版本。")
        if row["expires_at"]:
            remaining = (_iso_day(row["expires_at"]) - day).days
            if remaining < 0:
                continue
            if remaining <= 7:
                groups["expiring"].append(row)
        if row["review_due"]:
            groups["review_due"].append(row)
        if native:
            review = row.get("review_after")
            if not isinstance(review, str) or row["review_due"] != bool(review and review <= day.isoformat()):
                raise McpError("复查日期与状态不一致，请刷新。")
            if review and 0 < (_iso_day(review) - day).days <= 7:
                groups["review_soon"].append(row)
    return groups


_READ_TOOLS = frozenset({"stats", "capabilities", "classes", "index", "get", "list_page", "recent", "search", "history"})
_EDIT_FIELDS = frozenset({"title", "text", "tags", "tier", "expires_at", "last_verified_at", "review_after"})
_ACTIONS = {"upsert": "inserted", "patch": "updated", "rename": "renamed",
            "forget": "deleted", "restore": "restored"}


class SharedMemoryClient:
    """Thread-safe Streamable HTTP MCP client with automatic session recovery."""

    PROTOCOL_VERSION = "2025-03-26"

    def __init__(self, base_dir: pathlib.Path, timeout: float = 20.0):
        self.base_dir = base_dir
        self.timeout = timeout
        self._lock = threading.RLock()
        self._config: McpConfig | None = None
        self._session_id: str | None = None
        self._req_id = 0
        self._server_info: dict[str, Any] = {}
        self._native_reminders: bool | None = None
        self._http = urllib.request.build_opener(_NoRedirect)

    def reload_config(self) -> McpConfig:
        with self._lock:
            self._session_id = None
            self._native_reminders = None
            self._config = None
            self._config = discover_mcp_config(self.base_dir)
            return self._config

    @property
    def config(self) -> McpConfig:
        with self._lock:
            if self._config is None:
                self._config = discover_mcp_config(self.base_dir)
            return self._config

    def _next_id(self) -> int:
        self._req_id += 1
        return self._req_id

    def _raw_post(self, payload: dict[str, Any], session_id: str | None = None) -> tuple[int, str, str | None, str]:
        cfg = self.config
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "User-Agent": "MemoryPanel/2.6",
        }
        headers.update(cfg.headers)
        if session_id:
            headers["Mcp-Session-Id"] = session_id
            headers["MCP-Protocol-Version"] = self.PROTOCOL_VERSION

        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(cfg.url, data=data, headers=headers, method="POST")
        try:
            with self._http.open(req, timeout=self.timeout) as resp:
                status = resp.status
                ctype = resp.headers.get("Content-Type", "")
                new_sid = resp.headers.get("Mcp-Session-Id") or session_id
                body = resp.read().decode("utf-8", errors="replace")
                return status, ctype, new_sid, body
        except urllib.error.HTTPError as exc:
            exc.close()
            raise McpError(
                f"记忆服务返回 HTTP {exc.code}，请检查配置、网络或权限。",
                status_code=exc.code if 400 <= exc.code <= 599 else 502,
            ) from exc
        except urllib.error.URLError as exc:
            raise McpError("无法连接远端记忆服务，请检查网络或代理设置。", status_code=503) from exc
        except TimeoutError as exc:
            raise McpError("连接远端记忆服务超时，请检查网络或代理设置。", status_code=504) from exc

    def _ensure_session(self, force: bool = False) -> str:
        with self._lock:
            if self._session_id and not force:
                return self._session_id

            init_payload = {
                "jsonrpc": "2.0",
                "id": self._next_id(),
                "method": "initialize",
                "params": {
                    "protocolVersion": self.PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": {"name": "MemoryPanel", "version": "2.6.0"},
                },
            }
            _, ctype, sid, body = self._raw_post(init_payload, session_id=None)
            msg = _parse_mcp_response(ctype, body)
            if "error" in msg:
                raise McpError("MCP 初始化失败，请检查服务版本和权限。")
            result = msg.get("result") or {}
            self._server_info = result.get("serverInfo") or {}
            self._session_id = sid or ""

            # Send notifications/initialized (best-effort)
            try:
                self._raw_post(
                    {"jsonrpc": "2.0", "method": "notifications/initialized"},
                    session_id=self._session_id or None,
                )
            except McpError:
                pass

            return self._session_id

    def call_tool(self, name: str, arguments: dict[str, Any] | None = None) -> Any:
        args = arguments or {}
        with self._lock:
            last_error: Exception | None = None
            retryable = name in _READ_TOOLS
            for attempt in range(2 if retryable else 1):
                sid = self._ensure_session(force=(attempt > 0))
                payload = {
                    "jsonrpc": "2.0",
                    "id": self._next_id(),
                    "method": "tools/call",
                    "params": {"name": name, "arguments": args},
                }
                try:
                    _, ctype, new_sid, body = self._raw_post(payload, session_id=sid or None)
                    if new_sid:
                        self._session_id = new_sid
                    msg = _parse_mcp_response(ctype, body)
                    if "error" in msg:
                        err = msg["error"]
                        err_msg = err.get("message", str(err)) if isinstance(err, dict) else str(err)
                        # Session expired or invalid session -> retry once
                        if retryable and attempt == 0 and ("session" in err_msg.lower() or "initialized" in err_msg.lower()):
                            self._session_id = None
                            continue
                        raise McpError(f"MCP 工具 {name} 调用失败，请刷新确认。")
                    result = msg.get("result") or {}
                    if result.get("isError"):
                        raise McpError(f"MCP 工具 {name} 返回错误，请检查输入和权限。")
                    return _checked_result(self._parse_tool_result(result))
                except McpError as exc:
                    last_error = exc
                    if retryable and attempt == 0 and exc.status_code in (400, 404, 410) and isinstance(exc.__cause__, urllib.error.HTTPError):
                        self._session_id = None
                        continue
                    raise
            if last_error:
                raise last_error
            raise McpError(f"MCP 工具 `{name}` 调用失败")

    @staticmethod
    def _extract_text(result: dict[str, Any]) -> str:
        content = result.get("content")
        if isinstance(content, list):
            parts = [
                str(item.get("text", ""))
                for item in content
                if isinstance(item, dict) and item.get("type") == "text"
            ]
            if parts:
                return "\n".join(parts)
        structured = result.get("structuredContent")
        if isinstance(structured, dict) and "result" in structured:
            return str(structured["result"])
        return json.dumps(result, ensure_ascii=False)

    def _parse_tool_result(self, result: dict[str, Any]) -> Any:
        text = self._extract_text(result).strip()
        if not text:
            return None
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            return text

    # ---- High-level shared-memory operations ----

    def health(self) -> dict[str, Any]:
        with self._lock:
            t0 = time.perf_counter()
            stats = self.get_stats()
            caps = self.capabilities(stats)
            return {
                "ok": True,
                "endpoint": self.config.safe_endpoint,
                "configSource": self.config.source_label,
                "serverKey": self.config.server_key,
                "latencyMs": round((time.perf_counter() - t0) * 1000, 1),
                "stats": stats,
                "capabilities": caps,
                "readOnly": caps["role"] == "reader",
            }

    def get_stats(self) -> dict[str, Any]:
        stats = _object(self.call_tool("stats"))
        if type(stats.get("total")) is not int or stats["total"] < 0:
            raise McpError("无法确认记忆库条数，请检查服务版本。")
        return stats

    def capabilities(self, stats: dict[str, Any] | None = None) -> dict[str, Any]:
        if stats is None:
            stats = self.get_stats()
        schema = str(stats.get("schema_version", ""))
        if schema != "2.3":
            return {"role": "reader", "schema_version": schema, "client": ""}
        caps = _object(self.call_tool("capabilities"))
        if caps.get("schema_version") != "2.3" or caps.get("role") not in ("reader", "writer", "admin"):
            raise McpError("无法确认当前客户端权限，请检查服务版本。")
        role = caps["role"]
        if not self.config.authenticated or (role == "admin" and
                                              (not self.config.panel or caps.get("client") != "memorypanel")):
            role = "reader"
        return {"schema_version": schema, "role": role, "client": caps.get("client", "")}

    def _require(self, *, admin: bool = True) -> None:
        role = self.capabilities()["role"]
        if role != "admin" and (admin or role != "writer"):
            raise McpError("当前凭据无权执行此操作，旧版服务仅支持只读浏览。", 403)

    def tree_root(self, include_expired: bool = False) -> dict[str, Any]:
        """No stats, index, summaries or bodies needed for the class tree."""
        with self._lock:
            started = time.perf_counter()
            data = _object(self.call_tool("classes", {"include_expired": include_expired, "detail": "summary"}))
            groups = data.get("classes")
            if not isinstance(groups, list) or len(groups) != data.get("class_count"):
                raise McpError("类目统计不完整，请重新同步。")
            result, seen = [], set()
            for group in groups:
                row = _object(group)
                name, prefix, count = row.get("class"), row.get("prefix"), row.get("count")
                if (not isinstance(name, str) or not name or name in seen or not _positive(count)
                        or (prefix != name + "." and not (name == "unclassified" and prefix == ""))):
                    raise McpError("类目格式异常，请检查目录。")
                result.append({"class": name, "prefix": prefix, "count": count})
                seen.add(name)
            total = sum(g["count"] for g in result)
            if total != data.get("total_items"):
                raise McpError("记忆条数和类目统计不一致。")
            reminders = _reminder_summary(data)
            if reminders and max(reminders["review_due"] + reminders["review_soon"], reminders["expiring"]) > total:
                raise McpError("提醒数量超过记忆总数，请刷新。")
            caps = self.capabilities({"schema_version": data.get("schema_version")})
            self._native_reminders = reminders is not None
            return {"classes": result, "total_items": total, "capabilities": caps,
                    "reminders": reminders,
                    "readOnly": caps["role"] == "reader", "latencyMs": round(1000 * (time.perf_counter() - started))}

    @staticmethod
    def _directory_rows(rows: Any) -> list[dict[str, Any]]:
        # Only explicitly permitted fields cross this boundary. In particular,
        # search summaries include a snippet, which can itself contain private text.
        if not isinstance(rows, list):
            raise McpError("目录响应不完整，请刷新。")
        fields = ("id", "key", "title", "tier", "tags", "version", "updated_at",
                  "expires_at", "review_after", "review_due", "chars")
        result, seen = [], set()
        for raw in rows:
            row = _object(raw)
            if (not _positive(row.get("id")) or row["id"] in seen or not _positive(row.get("version"))
                    or not isinstance(row.get("key"), str) or not isinstance(row.get("title"), str)):
                raise McpError("目录中有无效或重复条目，请刷新。")
            seen.add(row["id"])
            result.append({k: row[k] for k in fields if k in row})
        return result

    def tree_index(self, prefix: str, include_expired: bool = False) -> list[dict[str, Any]]:
        if not prefix or not prefix.endswith(".") or prefix.count(".") != 1 or not prefix[:-1].strip():
            raise McpError("请选择一个类目。", 400)
        # Older, unkeyed rows have no matching prefix in MCP v2.3.
        orphan = prefix == "unclassified."
        result = _object(self.call_tool("index", {"prefix": "" if orphan else prefix,
                                                  "include_expired": include_expired}))
        items = self._directory_rows(result.get("items"))
        if result.get("count") != len(items):
            raise McpError("目录条数不一致，请重新打开。")
        if orphan:
            return [row for row in items if not row["key"] or row["key"].startswith(prefix)]
        if any(not row["key"].startswith(prefix) for row in items):
            raise McpError("目录与请求的类目不一致，请刷新。")
        return items

    def tree_search(self, query: str, include_expired: bool = False) -> list[dict[str, Any]]:
        if not query.strip():
            raise McpError("请输入搜索词。", 400)
        return self._directory_rows(self.call_tool("search", {"query": query.strip(), "limit": 100,
                                                            "detail": "summary", "include_expired": include_expired}))

    def tree_reminders(self, kind: str = "") -> dict[str, Any]:
        if kind and kind not in _REMINDERS:
            raise McpError("请选择有效的提醒类型。", 400)
        with self._lock:
            if self._native_reminders is None or (not kind and self._native_reminders):
                summary = self.tree_root()["reminders"]
                if not kind and summary is not None:
                    return {"reminders": summary}
            if not self._native_reminders and kind == "review_soon":
                raise McpError("当前记忆服务不提供未来复查日期，请升级服务。", 422)
            args = {"reminder": kind} if self._native_reminders else {"include_expired": False}
            data = _object(self.call_tool("index", args))
            items = self._directory_rows(data.get("items"))
            if (data.get("schema_version") != "2.3" or type(data.get("count")) is not int
                    or data["count"] != len(items) or data.get("prefix")):
                raise McpError("提醒目录不完整，请检查记忆服务版本。")
            counts = _reminder_summary(data)
            if self._native_reminders != (counts is not None):
                raise McpError("提醒接口已变化，请重新同步。", 409)
            if counts:
                groups = _reminder_groups(items, _iso_day(counts["as_of"]), native=True)
                if len(items) != counts[kind] or len(groups[kind]) != len(items):
                    raise McpError("提醒目录与统计不一致，请重新同步。")
            else:
                # Original v2.3 index reports review_due but omits review_after.
                day = dt.datetime.now(_BEIJING).date()
                groups = _reminder_groups(items, day, native=False)
                counts = {"as_of": day.isoformat(), "days": 7, "review_soon": None,
                          "review_due": len(groups["review_due"]), "expiring": len(groups["expiring"])}
            result = {"reminders": counts}
            if kind:
                result["items"] = groups[kind]
            return result

    def tree_item(self, memory_id: int, include_expired: bool = False) -> dict[str, Any]:
        reply = _object(self.call_tool("get", {"memory_id": memory_id, "include_expired": include_expired}),
                        success=True)
        row = _object(reply.get("item"))
        if (row.get("id") != memory_id or not _positive(row.get("version")) or row.get("deleted_at")
                or not isinstance(row.get("text"), str) or not isinstance(row.get("key"), str)):
            raise McpError("记录与请求不一致，请刷新目录。")
        return row

    def _pages(self, deleted: bool, revision: int) -> tuple[list[dict[str, Any]], int]:
        """Read a complete ascending-ID snapshot. Reject stale, partial or looping pages."""
        items: list[dict[str, Any]] = []
        after, total = 0, -1
        while True:
            page = _object(self.call_tool("list_page", {
                "after_id": after, "limit": 100, "include_expired": True,
                "deleted": deleted, "revision": revision,
            }), success=True)
            rows = page.get("items")
            if (not isinstance(rows, list) or type(page.get("has_more")) is not bool
                    or type(page.get("revision")) is not int or page["revision"] < 0
                    or type(page.get("total")) is not int or page["total"] < 0):
                raise McpError("分页结构异常，请刷新确认。")
            if total == -1:
                total = page["total"]
            if page["revision"] != revision or page["total"] != total:
                raise McpError("读取期间记忆库发生变化，请重新同步。", 409)
            for item in rows:
                if (not isinstance(item, dict) or not _positive(item.get("id")) or item["id"] <= after
                        or not _positive(item.get("version")) or not isinstance(item.get("text"), str)
                        or bool(item.get("deleted_at")) != deleted):
                    raise McpError("条目缺失或重复，已停止加载。")
                after = item["id"]
                items.append(item)
            if not page["has_more"]:
                if len(items) != total:
                    raise McpError("读取条数与服务端不一致，已停止加载。")
                return items, revision
            if not rows or len(items) >= total or page.get("next_after_id") != after:
                raise McpError("分页游标异常，已停止加载。")

    def list_memories(self, *, deleted: bool = False, export: bool = False) -> dict[str, Any]:
        with self._lock:
            stats = self.get_stats()
            caps = self.capabilities(stats)
            if deleted and caps["role"] != "admin":
                raise McpError("当前凭据无权读取回收站。", 403)
            revision = None
            if caps["schema_version"] == "2.3":
                revision = stats.get("revision")
                if type(revision) is not int or revision < 0:
                    raise McpError("无法确认记忆库版本，请重新同步。")
                items, revision = self._pages(deleted, revision)
                complete = True
                if stats.get("trash_count" if deleted else "total") != len(items):
                    raise McpError("读取期间记忆库发生变化，请重新同步。", 409)
            else:
                items = self.call_tool("recent", {"limit": 500, "detail": "full", "include_expired": True})
                if not isinstance(items, list) or any(not isinstance(i, dict) for i in items):
                    raise McpError("旧版服务返回的条目列表无效。")
                complete = (len(items) == stats["total"] == len({i.get("id") for i in items})
                            and all(_positive(i.get("id")) and isinstance(i.get("text"), str) for i in items))
            if export and not complete:
                raise McpError("旧版服务无法返回全量记录，已中止导出。请先升级到 2.3。", 409)
            return {
                "items": items, "stats": stats, "capabilities": caps, "revision": revision,
                "complete": complete, "readOnly": caps["role"] == "reader",
            }

    def search_memories(self, query: str, limit: int = 100) -> list[dict[str, Any]]:
        items = self.call_tool("search", {
            "query": query, "limit": min(100, max(1, limit)), "detail": "full", "include_expired": True,
        })
        if not isinstance(items, list):
            raise McpError("远端检索结果不完整。")
        return items

    def _current(self, memory_id: int, version: int, *, deleted: bool = False) -> dict[str, Any]:
        if not _positive(memory_id) or not _positive(version):
            raise McpError("请提供有效的记忆 ID 和当前版本。", 400)
        reply = _object(self.call_tool("get", {
            "memory_id": memory_id, "include_expired": True, "include_deleted": deleted,
        }), success=True)
        item = _object(reply.get("item"))
        if item.get("id") != memory_id or item.get("version") != version:
            raise McpError("记忆已变更，请保留草稿并刷新后合并。", 409)
        if bool(item.get("deleted_at")) != deleted:
            raise McpError("记忆状态已变化，请刷新。", 409)
        return item

    def _write(self, name: str, args: dict[str, Any]) -> dict[str, Any]:
        # The read above improves diagnostics. Only the server's atomic version
        # comparison protects against another writer between get() and commit.
        result = _object(self.call_tool(name, args), success=True)
        item = _object(result.get("item"))
        if (not _positive(result.get("id")) or not _positive(result.get("version"))
                or result.get("action") != _ACTIONS[name] or not isinstance(result.get("key"), str)
                or ("memory_id" in args and result["id"] != args["memory_id"])
                or result["version"] != args["expected_version"] + 1
                or any(item.get(k) != result[k] for k in ("id", "key", "version"))):
            raise McpError("无法核实保存结果，请先刷新确认，避免重复提交。")
        return result

    @staticmethod
    def _fields(fields: dict[str, Any]) -> dict[str, str]:
        values = {k: v for k, v in fields.items() if k in _EDIT_FIELDS}
        if any(not isinstance(v, str) for v in values.values()):
            raise McpError("记忆字段需要使用文本格式。", 400)
        if "text" in values and not values["text"].strip():
            raise McpError("正文不能为空。", 400)
        return values

    def create_memory(self, key: str, **fields: Any) -> dict[str, Any]:
        values = self._fields(fields)
        if not isinstance(key, str) or not key.strip() or not values.get("text"):
            raise McpError("请提供主题键和正文。", 400)
        with self._lock:
            self._require(admin=False)
            return self._write("upsert", {"key": key.strip(), "expected_version": 0, **values})

    def update_memory(self, memory_id: int, version: int, *, key: str | None = None, **fields: Any) -> dict[str, Any]:
        values = self._fields(fields)
        with self._lock:
            self._require(admin=False)
            current = self._current(memory_id, version)
            if key is not None and key != current.get("key"):
                raise McpError("编辑时不能修改主题键，请使用单独的重命名操作。", 409)
            changes = {k: v for k, v in values.items() if current.get(k) != v}
            if not changes:
                raise McpError("没有需要保存的变更。", 400)
            return self._write("patch", {"memory_id": memory_id, "expected_version": version, **changes})

    def rename(self, memory_id: int, version: int, new_key: str) -> dict[str, Any]:
        if not isinstance(new_key, str) or not new_key.strip():
            raise McpError("请填写新主题键。", 400)
        with self._lock:
            self._require()
            self._current(memory_id, version)
            return self._write("rename", {
                "memory_id": memory_id, "expected_version": version, "new_key": new_key.strip(),
            })

    def forget(self, memory_id: int, version: int) -> dict[str, Any]:
        with self._lock:
            self._require()
            self._current(memory_id, version)
            return self._write("forget", {"memory_id": memory_id, "expected_version": version})

    def restore(self, memory_id: int, version: int, target_version: int = 0,
                new_key: str | None = None) -> dict[str, Any]:
        if type(target_version) is not int or target_version < 0:
            raise McpError("请指定有效的目标版本。", 400)
        if new_key is not None and (not isinstance(new_key, str) or not new_key.strip()):
            raise McpError("请填写有效的新主题键。", 400)
        with self._lock:
            self._require()
            self._current(memory_id, version, deleted=(target_version == 0))
            args = {"memory_id": memory_id, "version": target_version, "expected_version": version}
            if new_key is not None:
                args["new_key"] = new_key.strip()
            return self._write("restore", args)

    def history(self, memory_id: int) -> dict[str, Any]:
        with self._lock:
            self._require()
            result = _object(self.call_tool("history", {"memory_id": memory_id}), success=True)
            if not isinstance(result.get("items"), list) or _object(result.get("current")).get("id") != memory_id:
                raise McpError("历史记录不完整，请重新加载。")
            return result

    def compact(self, dry_run: bool = True, preview_id: str = "") -> dict[str, Any]:
        with self._lock:
            self._require()
            if not dry_run and (not isinstance(preview_id,str) or len(preview_id)!=64):
                raise McpError("请先核对体检预览。",409)
            args = {"dry_run": dry_run}
            if not dry_run:
                preview = _object(self.call_tool("compact", {"dry_run": True}), success=True)
                if preview.get("dry_run") is not True or preview.get("preview_id") != preview_id:
                    raise McpError("待处理清单已改变或服务无法校验，请重新体检。",409)
                args["preview_id"] = preview_id
            result = _object(self.call_tool("compact", args), success=True)
            if result.get("dry_run") is not dry_run:
                raise McpError("体检结果无法确认，请刷新。")
            return result
