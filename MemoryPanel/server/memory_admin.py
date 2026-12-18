"""Offline administration for SharedMemoryServer. Only standard-library imports."""
import argparse
import ast
import datetime as dt
import hashlib
import json
import os
import re
import secrets
import sqlite3
import sys
import tempfile
from contextlib import closing, contextmanager
from pathlib import Path

UTC = dt.timezone.utc
LOCAL = dt.timezone(dt.timedelta(hours=8))
FORMAT = "memory-admin-backup-v1"
NAME = re.compile(r"mem-(\d{8}T\d{12}Z)\.sqlite3")
STAMP = "%Y%m%dT%H%M%S%fZ"
CLIENTS = ("codex", "antigravity", "claude", "memorypanel")
CLIENT_NAME_RE = re.compile(r"^[a-z][a-z0-9_]{1,30}$")


def now():
    return dt.datetime.now(UTC)


def private_dir(path, create=False):
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or not path.is_dir():
        raise ValueError("A dedicated non-symlink directory is required")
    st = path.stat()
    if os.name == "posix" and (st.st_uid != os.geteuid() or st.st_mode & 0o077):
        raise ValueError("Use a private directory owned by this account, mode 0700")
    return path.resolve()


def publish_json(path, payload):
    # A completed JSON file appears atomically. Never replace an earlier file.
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        stage = Path(tmp) / "pending"
        with os.fdopen(os.open(stage, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as f:
            f.write((json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode())
            f.flush()
            os.fsync(f.fileno())
        os.link(stage, path)


def parse_clients(raw=None):
    source = raw if raw is not None else os.getenv("MEM_INIT_CLIENTS", "")
    if isinstance(source, str):
        names = [part.strip().lower() for part in source.split(",") if part.strip()]
    else:
        names = [str(part).strip().lower() for part in source if str(part).strip()]
    if not names:
        return list(CLIENTS)
    ordered = []
    for name in names:
        if not CLIENT_NAME_RE.fullmatch(name):
            raise ValueError(f"Invalid client name: {name!r}")
        if name not in ordered:
            ordered.append(name)
    if "memorypanel" not in ordered:
        ordered.append("memorypanel")
    return ordered


def init_clients(path, clients=None):
    directory = private_dir(path.parent, create=True)
    if path.exists() or path.is_symlink():
        raise FileExistsError("Refusing to replace any existing file")
    names = parse_clients(clients)
    config = {c: {"role": "admin" if c == "memorypanel" else "writer",
                  "token": secrets.token_urlsafe(32)} for c in names}
    publish_json(directory / path.name, config)
    return {"ok": True, "clients": names}


@contextmanager
def reader(path, frozen=False):
    # immutable is safe only for our closed, self-contained snapshots, never a live WAL.
    if not path.is_file():
        raise FileNotFoundError("Database file does not exist")
    uri = path.resolve().as_uri() + "?mode=ro" + ("&immutable=1" if frozen else "")
    with closing(sqlite3.connect(uri, uri=True, timeout=15)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")
        db.execute("SELECT id, text FROM memories LIMIT 0")
        yield db


def rules(server):
    # Accept literals only. No import, eval, decorators or service startup.
    fields = {}
    for n in ast.parse(server.read_text(encoding="utf-8-sig")).body:
        if isinstance(n, ast.Assign) and len(n.targets) == 1:
            target = n.targets[0]
        elif isinstance(n, ast.AnnAssign):
            target = n.target
        else:
            continue
        if not isinstance(target, ast.Name):
            continue
        if target.id in ("CLASS_ALIASES", "VALID_TIERS"):
            fields[target.id] = ast.literal_eval(n.value)
        if target.id == "KEY_RE" and isinstance(n.value, ast.Call):
            fields["KEY_RE"] = re.compile(ast.literal_eval(n.value.args[0]))
    if fields.keys() != {"KEY_RE", "CLASS_ALIASES", "VALID_TIERS"}:
        raise ValueError("Cannot read key/tier rules from supplied server.py")
    return fields["KEY_RE"], fields["CLASS_ALIASES"], fields["VALID_TIERS"]


def preflight(path, server):
    pattern, aliases, tiers = rules(server)
    instant = now()
    today = instant.astimezone(LOCAL).date()
    issues = {k: [] for k in ("missing_keys", "invalid_keys", "noncanonical",
                              "alias_collisions", "invalid_tiers", "invalid_dates",
                              "temp_without_expiry")}
    grouped, expired, newly_expired = {}, [], []
    with reader(path) as db:
        cols = {row[1] for row in db.execute("PRAGMA table_info(memories)")}
        select = [c if c in cols else fallback for c, fallback in
                  (("key", "''"), ("tier", "'warm'"), ("expires_at", "''"))]
        live = " WHERE COALESCE(deleted_at,'')=''" if "deleted_at" in cols else ""
        rows = db.execute("SELECT id," + ",".join(select) + " FROM memories" + live + " ORDER BY id").fetchall()
    for mid, raw, tier, exp in rows:
        key = str(raw or "").strip().lower().replace("-", "_").replace(" ", "_")
        if not key:
            issues["missing_keys"].append(mid)
        elif not pattern.fullmatch(key):
            issues["invalid_keys"].append(mid)
        else:
            cls, slug = key.split(".", 1)
            canonical = aliases.get(cls, cls) + "." + slug
            grouped.setdefault(canonical, []).append(mid)
            if canonical != raw:
                issues["noncanonical"].append({"id": mid, "canonical": canonical})
        if tier not in tiers:
            issues["invalid_tiers"].append(mid)
        if not exp:
            if tier == "temp":
                issues["temp_without_expiry"].append(mid)
        else:
            try:
                date = dt.date.fromisoformat(exp)
                if date.isoformat() != exp:
                    raise ValueError
            except (TypeError, ValueError):
                issues["invalid_dates"].append(mid)
            else:
                if date < today:
                    expired.append(mid)
                    if date >= instant.date():
                        newly_expired.append(mid)
    issues["alias_collisions"] = [{"canonical": k, "ids": ids}
                                  for k, ids in grouped.items() if len(ids) > 1]
    return {"ok": not any(issues.values()), "rows": len(rows), "today_utc8": str(today),
            "issues": issues, "expired_ids": expired, "expired_only_in_utc8_ids": newly_expired}


def fingerprint(db):
    if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise ValueError("SQLite integrity_check failed")
    if db.execute("PRAGMA foreign_key_check").fetchone():
        raise ValueError("SQLite foreign_key_check failed")
    schema = db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").fetchall()
    h = hashlib.sha256(repr(schema).encode())
    counts = {}
    for typ, name, _, _ in schema:
        if typ != "table":
            continue
        counts[name] = 0
        h.update(repr(name).encode())
        quoted = '"' + name.replace('"', '""') + '"'
        # Online Backup preserves page and table order, including duplicates and BLOBs.
        for row in db.execute("SELECT * FROM " + quoted + " NOT INDEXED"):
            h.update(repr(row).encode() + b"\n")
            counts[name] += 1
    return {"tables": counts, "content_sha256": h.hexdigest()}


def copy_database(source, target):
    os.close(os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
    with closing(sqlite3.connect(target)) as dst:
        source.backup(dst, pages=256)
        if dst.execute("PRAGMA journal_mode=DELETE").fetchone()[0] != "delete":
            raise ValueError("Snapshot requires a WAL sidecar")


def file_digest(path):
    h = hashlib.sha256()
    with path.open("rb") as f:
        for part in iter(lambda: f.read(1024 * 1024), b""):
            h.update(part)
    return h.hexdigest()


def drill(snapshot, expected):
    # No recovery destination is accepted from the caller. Never restore in-place.
    with tempfile.TemporaryDirectory(prefix="drill-", dir=snapshot.parent) as tmp:
        restored = Path(tmp) / "restored.sqlite3"
        with reader(snapshot, frozen=True) as db:
            if fingerprint(db) != expected:
                raise ValueError("Snapshot does not match original transaction")
            copy_database(db, restored)
        with reader(restored, frozen=True) as db:
            if fingerprint(db) != expected:
                raise ValueError("Restored schema or data differs")


def manifest(directory, name):
    if not NAME.fullmatch(name):
        raise ValueError("Invalid snapshot name")
    snap = directory / name
    meta = directory / (name + ".json")
    if any(p.is_symlink() or not p.is_file() for p in (snap, meta)):
        raise ValueError("Missing or unsafe snapshot pair")
    data = json.loads(meta.read_text(encoding="utf-8"))
    if (not isinstance(data, dict) or data.get("format") != FORMAT or
            data.get("snapshot") != name or data.get("ok") is not True or
            file_digest(snap) != data.get("sha256")):
        raise ValueError("Invalid manifest or SHA-256 mismatch")
    return data


def names(directory):
    return sorted(p.name[:-5] for p in directory.glob("mem-*.sqlite3.json")
                  if NAME.fullmatch(p.name[:-5]))


def prune(directory, current, keep_days):
    cutoff = now() - dt.timedelta(days=keep_days)
    removed, skipped = [], []
    for name in names(directory):
        if name == current:
            continue
        try:
            stamp = dt.datetime.strptime(NAME.fullmatch(name)[1], STAMP).replace(tzinfo=UTC)
            if stamp >= cutoff:
                continue
            meta = manifest(directory, name)
            if dt.datetime.fromisoformat(meta["last_success_utc"]) >= cutoff:
                continue
            (directory / name).unlink()
            (directory / (name + ".json")).unlink()
            removed.append(name)
        except (ValueError, OSError, KeyError, TypeError):
            skipped.append(name)
    return {"removed": removed, "skipped": skipped}


def backup(path, directory, keep_days=14):
    if keep_days < 1:
        raise ValueError("Retention must be at least one day")
    directory = private_dir(directory, create=True)
    if directory in path.resolve().parents:
        raise ValueError("Keep the live database outside the dedicated backup folder")
    name = "mem-" + now().strftime(STAMP) + ".sqlite3"
    with tempfile.TemporaryDirectory(prefix="backup-", dir=directory) as tmp:
        stage = Path(tmp) / name
        with reader(path) as src:
            expected = fingerprint(src)
            copy_database(src, stage)
        drill(stage, expected)
        report = {"format": FORMAT, "snapshot": name, "ok": True,
                  "sha256": file_digest(stage), "verified": expected,
                  "last_success_utc": now().isoformat()}
        os.link(stage, directory / name)
        publish_json(directory / (name + ".json"), report)
    report["retention"] = prune(directory, name, keep_days)
    return report


def inspect(directory, snapshot=None, max_age_hours=36, verify=False):
    directory = private_dir(directory)
    if snapshot is None:
        candidates = names(directory)
        if not candidates:
            raise ValueError("No completed snapshot")
        snapshot = candidates[-1]
    data = manifest(directory, snapshot)
    age = (now() - dt.datetime.fromisoformat(data["last_success_utc"])).total_seconds()
    data["age_hours"] = round(age / 3600, 2)
    if verify:
        drill(directory / snapshot, data["verified"])
        data["drill_success_utc"] = now().isoformat()
    else:
        data["ok"] = 0 <= age <= max_age_hours * 3600
        data["max_age_hours"] = max_age_hours
    return data


def main():
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="action", required=True)
    check = sub.add_parser("preflight")
    check.add_argument("--db", type=Path, required=True)
    check.add_argument("--server", type=Path, default=Path(__file__).with_name("server.py"))
    init_cmd = sub.add_parser("init-clients")
    init_cmd.add_argument("--out", type=Path, required=True)
    init_cmd.add_argument("--clients", help="Comma-separated writer client names (memorypanel admin is always included)")
    save, verify, status = (sub.add_parser(n) for n in ("backup", "verify", "status"))
    for command in (save, verify, status):
        command.add_argument("--dir", type=Path, required=True)
    save.add_argument("--db", type=Path, required=True)
    save.add_argument("--keep-days", type=int, default=14)
    verify.add_argument("--snapshot")
    status.add_argument("--max-age-hours", type=int, default=36)
    args = p.parse_args()
    try:
        if args.action == "preflight":
            result = preflight(args.db, args.server)
        elif args.action == "init-clients":
            result = init_clients(args.out, args.clients)
        elif args.action == "backup":
            result = backup(args.db, args.dir, args.keep_days)
        elif args.action == "verify":
            result = inspect(args.dir, args.snapshot, verify=True)
        else:
            result = inspect(args.dir, max_age_hours=args.max_age_hours)
    except (OSError, ValueError, TypeError, KeyError, SyntaxError, OverflowError, sqlite3.Error) as e:
        result = {"ok": False, "error": type(e).__name__, "detail": str(e)}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
