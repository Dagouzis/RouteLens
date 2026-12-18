"""Local proposal inbox. The CLI has no MCP connection, approval or deletion command."""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import secrets
import sqlite3
import sys
import unicodedata
from contextlib import closing, contextmanager
from pathlib import Path

from mcp_client import McpError, _load_dotenv_file

REQUIRED = {"meta", "infra", "project", "lesson", "pref", "todo", "study", "note"}
CLIENTS = {
    "Codex": ".codex/AGENTS.md",
    "Antigravity": ".gemini/config/rules/shared-memory.md",
    "Claude": ".claude/CLAUDE.md",
}
CLASS_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{1,23}$")
LIMITS = {"title": 80, "project": 100, "context": 200, "problem": 200, "method": 640, "limits": 240}
CN = dt.timezone(dt.timedelta(hours=8))
# Fail before persisting a draft. The MCP server runs its own independent check.
SENSITIVE = re.compile(
    r"(?:vless|vmess|trojan|ssr?|hysteria2|hy2|tuic)://|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY"
    r"|(?:https?|socks5h?)://[^/\s:@]+:[^/\s@]+@|bearer\s+[a-z0-9_+/=~.-]{8,}"
    r"|(?:sk-|gh[pousr]_|github_pat_)[a-z0-9_-]{16,}"
    r"|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}"
    r"|(?:passw(?:or)?d|pwd|api[_-]?key|token|secret|cookie|口令|密码|私钥|密钥|\bpbk|\bsid)"
    r"""['"]?\s*[:=：\s]\s*['"]?[!-~]{5,}""", re.I)


def today():
    return dt.datetime.now(CN).date()


def pack(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(value):
    return hashlib.sha256(pack(value).encode("utf-8")).hexdigest()


def configured_required(env=None):
    source = env if env is not None else os.environ
    raw = str(source.get("MEM_PANEL_REQUIRED_CLASSES", "") or "").strip()
    if not raw:
        return set(REQUIRED)
    classes = {part.strip().lower() for part in raw.replace("，", ",").split(",") if part.strip()}
    valid = {name for name in classes if CLASS_NAME_RE.fullmatch(name)}
    return valid or set(REQUIRED)


def configured_clients(env=None):
    source = env if env is not None else os.environ
    raw = str(source.get("MEM_PANEL_CLIENT_RULES", "") or "").strip()
    if not raw:
        return dict(CLIENTS)
    parsed = {}
    for entry in raw.replace("，", ",").split(","):
        entry = entry.strip()
        if not entry or "=" not in entry:
            continue
        name, rel = (part.strip() for part in entry.split("=", 1))
        rel_path = Path(rel)
        if not name or not rel or rel_path.is_absolute() or ".." in rel_path.parts:
            continue
        parsed[name] = rel
    return parsed or dict(CLIENTS)


def map_report(home: Path, groups=(), *, clients=None, required=None, env=None):
    """Return only class names and consistency flags, never rule contents."""
    client_map = dict(clients) if clients is not None else configured_clients(env)
    required_set = set(required) if required is not None else configured_required(env)
    base_home = home.resolve()
    maps, fingerprints = {}, {}
    for name, filename in client_map.items():
        rel_path = Path(filename)
        if rel_path.is_absolute() or ".." in rel_path.parts:
            continue
        file = (base_home / rel_path).resolve()
        if not file.is_relative_to(base_home):
            continue
        try:
            if not file.is_file() or file.stat().st_size > 524288:
                continue
            raw = file.read_text("utf-8-sig")
        except (OSError, UnicodeError):
            continue
        memory = re.search(r"(?ms)^## 共享记忆.*?(?=^## |^# |\Z)", raw)
        if not memory:
            continue
        block = memory.group()
        lines = re.findall(r"(?m)^[ \t]*- [^\n]*", block)
        maps[name] = {cls for line in lines for cls in re.findall(r"\x60([a-z][a-z0-9_]{1,23})\.\*\x60", line)}
        rules = re.search(r"(?s)<!-- reflection:v2.6 -->(.*?)<!-- /reflection -->", block)
        if rules and "lesson." in rules.group(1) and "expected_version" in rules.group(1):
            fingerprints[name] = digest(rules.group(1).strip())
    expected = required_set.union(*maps.values())
    rows = []
    for name in client_map:
        rows.append(dict(name=name, available=name in maps, protocol=name in fingerprints,
                         missing=sorted(expected - maps[name]) if name in maps else []))
    drift = len(set(fingerprints.values())) > 1
    good = not drift and all(c["available"] and c["protocol"] and not c["missing"] for c in rows)
    common = set.intersection(*maps.values()) if maps else set()
    return dict(clients=rows, consistent=good, drift=drift,
                dynamic=sorted({g["class"] for g in groups} - common - {"unclassified"}),
                common=sorted(common))


def plain(value, limit):
    if not isinstance(value, str) or not value.strip() or len(value.strip()) > limit:
        raise ValueError("请检查必填项与字数限制。")
    value = value.strip()
    if any(unicodedata.category(c) in ("Cc", "Cf", "Cs") for c in value):
        raise ValueError("字段须为单行文本，不可含控制字符。")
    if SENSITIVE.search(unicodedata.normalize("NFKC", value)):
        raise ValueError("疑似含凭据或连接信息，已拒绝暂存。")
    return value


def normalized(value):
    return re.sub(r"[\W_]+", "", unicodedata.normalize("NFKC", value).casefold())


def validate(raw):
    allowed = set(LIMITS) | {"key", "tags", "evidence", "base_id", "base_version", "verified_on"}
    if not isinstance(raw, dict) or raw.keys() - allowed:
        raise ValueError("候选字段无效，不接受额外写入参数。")
    c = {k: plain(raw.get(k), size) for k, size in LIMITS.items()}
    c["key"] = plain(raw.get("key"), 55)
    if not re.fullmatch(r"lesson\.[a-z0-9_]{1,48}", c["key"]):
        raise ValueError("经验键须为 lesson.小写英文数字或下划线。")
    proofs = raw.get("evidence")
    if not isinstance(proofs, list) or not 2 <= len(proofs) <= 3:
        raise ValueError("需要 2–3 条独立实践依据。")
    c["evidence"] = [plain(p, 180) for p in proofs]
    examples = [normalized(p) for p in c["evidence"]]
    if len(set(examples)) != len(examples) or any(len(p) < 4 for p in examples):
        raise ValueError("实践依据太短或重复。")
    tags = raw.get("tags", [])
    if not isinstance(tags, list) or len(tags) > 8:
        raise ValueError("最多 8 个主题标签。")
    c["tags"] = [plain(tag, 32) for tag in tags]
    if any("," in t or "，" in t for t in c["tags"]):
        raise ValueError("请将每个标签单独列出。")
    if "base_id" in raw or "base_version" in raw:
        for field in ("base_id", "base_version"):
            if type(raw.get(field)) is not int or not 0 < raw[field] < 2**63:
                raise ValueError("修订经验必须同时提供正整数 base_id 和 base_version。")
            c[field] = raw[field]
    if "verified_on" in raw:
        date = plain(raw["verified_on"], 10)
        try:
            value = dt.date.fromisoformat(date)
        except ValueError:
            raise ValueError("核实日期需要 YYYY-MM-DD。") from None
        if value.isoformat() != date or value > today():
            raise ValueError("核实日期无效或晚于今天。")
        c["verified_on"] = date
    if len(body(c)) > 1200:
        raise ValueError("经验正文连同标题字段说明不超过 1200 字。")
    return c


def body(c):
    parts = [("适用场景","context"), ("问题","problem"), ("做法","method"),
             ("边界与例外","limits"), ("来源项目","project")]
    return "\n".join([f"【{label}】{c[k]}" for label,k in parts] +
                     ["【实践依据】"] + ["- " + proof for proof in c["evidence"]])


def preview(c, client):
    """Only open a matching current record. Never merge based on the key alone."""
    rows = client.tree_index("lesson.", include_expired=True)
    key = c["key"]
    match = next((r for r in rows if r["key"] == key), None)
    old, problem = None, ""
    if match:
        if match.get("expires_at") and match["expires_at"] < today().isoformat():
            problem = "同键经验已过期。请先核对过期记录，不能重复创建。"
        elif "base_id" not in c:
            problem = "同键经验已经存在。请核对后按原 ID 和版本提出修订。"
        elif (match["id"],match["version"]) != (c["base_id"],c["base_version"]):
            problem = "原条目已变化。请基于最新版本重新复盘。"
        else:
            old = client.tree_item(match["id"])
            if old["key"] != key or old["version"] != c["base_version"]:
                raise McpError("读取期间原条目已变化，请重新核对。",409)
    elif "base_id" in c:
        problem = "未找到对应原条目。已阻止将修订作为新经验写入。"
    same = [dict(key=r["key"], title=r["title"]) for r in rows
            if r["key"] != key and normalized(r["title"]) == normalized(c["title"])]
    if same and not problem:
        problem = "已有其他键使用同一标题。请先核对是否重复。"
    current = old or {}
    tags = {}
    for tag in [*current.get("tags","").split(","), "lesson", *c["tags"]]:
        if tag.strip():
            tags.setdefault(tag.strip().casefold(),tag.strip())
    fields = {"title": c["title"], "text": body(c), "tags": ",".join(tags.values()),
              "review_after": current.get("review_after") or (today()+dt.timedelta(days=90)).isoformat()}
    if c.get("verified_on"):
        if c["verified_on"] < current.get("last_verified_at",""):
            problem = "候选核实日早于原记录，请重新核对。"
        fields["last_verified_at"] = c["verified_on"]
    if not old:
        fields["tier"] = "warm"
    if old and fields["review_after"] <= today().isoformat() and c.get("verified_on"):
        fields["review_after"] = (today()+dt.timedelta(days=90)).isoformat()
    changes = {k:v for k,v in fields.items() if current.get(k) != v}
    if not changes:
        problem = "与原条目完全一致，无需重复保存。"
    return {"proposal": c, "existing": old, "fields": fields, "changes": changes,
            "blocked": problem, "similar": same[:3]}


class Inbox:
    def __init__(self, folder: Path):
        self.path = folder / "pending.sqlite3"

    @contextmanager
    def connection(self, create=False):
        if create:
            self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.path.is_symlink() or self.path.parent.is_symlink():
            raise ValueError("本地候选目录不允许链接。")
        mode = "rwc" if create else "rw"
        with closing(sqlite3.connect(self.path.absolute().as_uri()+"?mode="+mode, uri=True, timeout=4)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA secure_delete=ON")
            if create:
                db.execute("CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, name TEXT UNIQUE, "
                           "title TEXT, project TEXT, created TEXT, data TEXT)")
            with db:
                yield db

    def stage(self, proposals):
        if not isinstance(proposals, list) or not 1 <= len(proposals) <= 3:
            raise ValueError("每次只能提交 1–3 个候选。")
        validated = [validate(c) for c in proposals]
        with self.connection(create=True) as db:
            db.execute("BEGIN IMMEDIATE")
            items = []
            for c in validated:
                key = c["key"]
                old = db.execute("SELECT id,data FROM inbox WHERE name=?", (key,)).fetchone()
                if old:
                    if pack(c) != old[1]:
                        raise ValueError("同键草稿已存在，请先在面板核对，未覆盖原稿。")
                    items.append(dict(id=old[0], key=key, added=False))
                    continue
                if any(normalized(t[0]) == normalized(c["title"]) for t in db.execute("SELECT title FROM inbox")):
                    raise ValueError("待审核中已有相同标题。")
                uid = secrets.token_hex(16)
                db.execute("INSERT INTO inbox VALUES (?,?,?,?,?,?)",
                           (uid,key,c["title"],c["project"],today().isoformat(),pack(c)))
                items.append(dict(id=uid, key=key, added=True))
        return items

    def count(self):
        if not self.path.is_file():
            return 0
        with self.connection() as db:
            return db.execute("SELECT COUNT(*) FROM inbox").fetchone()[0]

    def listing(self):
        if not self.path.is_file():
            return []
        with self.connection() as db:
            db.row_factory = sqlite3.Row
            return [dict(row) for row in db.execute("SELECT id,name AS key,title,project,created FROM inbox ORDER BY rowid DESC")]

    def review(self, uid, client, action="preview", proof=""):
        if not self.path.is_file():
            raise McpError("该候选已处理，请刷新。",409)
        with self.connection() as db:
            if action != "preview":
                db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT data FROM inbox WHERE id=?", (uid,)).fetchone()
            if not row:
                raise McpError("该候选已处理，请刷新。",409)
            if action == "dismiss":
                db.execute("DELETE FROM inbox WHERE id=?", (uid,))
                return {"ok":True, "action":"dismissed"}
            c = validate(json.loads(row[0]))
            report = preview(c,client)
            checksum = digest([uid,report])
            if action == "preview":
                return dict(report, preview_id=checksum)
            if (action != "approve" or not isinstance(proof,str)
                    or not re.fullmatch("[0-9a-f]{64}",proof) or not secrets.compare_digest(proof,checksum)):
                raise McpError("预览已变化，请重新查看后再确认。",409)
            if report["blocked"]:
                raise McpError(report["blocked"],409)
            if "base_id" in c:
                result = client.update_memory(c["base_id"], c["base_version"],key=c["key"],**report["changes"])
            else:
                result = client.create_memory(c["key"],**report["changes"])
            if (result.get("ok") is not True or result.get("key") != c["key"] or
                    any(result["item"].get(k) != v for k,v in report["changes"].items())):
                raise McpError("未能核实写入结果，已保留候选，请刷新核查。",502)
            db.execute("DELETE FROM inbox WHERE id=?", (uid,))
            return result


def local_inbox(project, env=None):
    project = Path(project).resolve()
    source = env if env is not None else os.environ
    custom = str(source.get("MEM_PANEL_INBOX_DIR", "") or "").strip()
    if custom:
        target = Path(custom).expanduser()
        if not target.is_absolute():
            target = project / target
        return Inbox(target)
    return Inbox(project / ".local" / "reflection-inbox")


def main():
    parser = argparse.ArgumentParser(description="本机经验候选，不连接 MCP，不接受自动批准。")
    parser.add_argument("action", choices=("stage","check-map"))
    args = parser.parse_args()
    project_dir = Path(__file__).resolve().parent
    env = {**_load_dotenv_file(project_dir / ".env.local"), **os.environ}
    try:
        if args.action == "check-map":
            report = map_report(Path.home(), env=env)
            result = dict(ok=report["consistent"], **report)
        else:
            raw = sys.stdin.buffer.read(65537)
            if len(raw) > 65536:
                raise ValueError("输入过大，请精简。")
            proposals = json.loads(raw.decode("utf-8-sig"))
            items = local_inbox(project_dir, env=env).stage(proposals)
            result = dict(ok=True,items=items)
    except (UnicodeError, RecursionError, json.JSONDecodeError, OSError, sqlite3.Error):
        result = dict(ok=False, error="输入格式或候选目录异常，未确认暂存。")
    except ValueError as exc:
        result = dict(ok=False, error=str(exc))
    print(json.dumps(result,ensure_ascii=True))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
