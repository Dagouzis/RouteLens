"""Read completed MemoryAdmin snapshots over SSH and protect them on Windows.

The remote 'stream' command only uses the standard library and memory_admin.
The client keeps plaintext in memory except on explicit isolated recovery.
"""
import argparse
import ctypes
import datetime as dt
import hashlib
import json
import os
import re
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
from contextlib import closing
from pathlib import Path

import memory_admin as admin


DEFAULT_REMOTE_DIR = "/opt/shared-memory"
REMOTE_DIR_RE = re.compile(r"^/[A-Za-z0-9_./-]{1,128}$")


def remote_command(remote_dir=None):
    directory = (remote_dir if remote_dir is not None else os.getenv("MEM_OFFSITE_REMOTE_DIR") or DEFAULT_REMOTE_DIR).strip()
    if not REMOTE_DIR_RE.fullmatch(directory) or ".." in directory.split("/"):
        raise Rejected("invalid_remote_dir")
    return (f"cd {directory} && ./venv/bin/python -E -B -s ./offsite.py "
            "stream --dir ./backups/verified")


REMOTE = remote_command(DEFAULT_REMOTE_DIR)
MAGIC = b"shared-memory-offsite-v1\n"
ENVELOPE = b"memory-dpapi-v1\n"
SUFFIX = ".dpapi"
MAX_DB = 64 * 1024 * 1024
MAX_HEADER = 64 * 1024
MAX_STREAM = MAX_DB + MAX_HEADER + len(MAGIC) + 1
MAX_HOURS = 36


class Rejected(Exception):
    """Only static, non-sensitive reason codes may be shown to the caller."""


def bounded(reader, limit):
    data = reader.read(limit + 1)
    if not data or len(data) > limit:
        raise Rejected("empty_or_oversized")
    return data


def valid_name(name):
    return isinstance(name, str) and name.isascii() and admin.NAME.fullmatch(name)


def age_seconds(meta):
    if (not isinstance(meta, dict) or not valid_name(meta.get("snapshot"))
            or meta.get("format") != admin.FORMAT or meta.get("ok") is not True):
        raise Rejected("invalid_manifest")
    stamp = dt.datetime.strptime(admin.NAME.fullmatch(meta["snapshot"])[1], admin.STAMP)
    complete = dt.datetime.fromisoformat(meta["last_success_utc"])
    if not complete.tzinfo or not stamp.replace(tzinfo=admin.UTC) <= complete <= admin.now():
        raise Rejected("invalid_timestamp")
    return (admin.now() - complete).total_seconds()


def frame(directory):
    """Only the most recent published, checksum-verified pair may be sent."""
    directory = admin.private_dir(directory)
    candidates = admin.names(directory)
    if not candidates:
        raise Rejected("no_completed_snapshot")
    name = candidates[-1]
    if (directory / (name + ".json")).stat().st_size > MAX_HEADER:
        raise Rejected("oversized_manifest")
    meta = admin.manifest(directory, name)
    if age_seconds(meta) > MAX_HOURS * 3600:
        raise Rejected("stale_snapshot")
    with (directory / name).open("rb") as stream:
        raw = bounded(stream, MAX_DB)
    if hashlib.sha256(raw).hexdigest() != meta["sha256"]:
        raise Rejected("changed_snapshot")
    header = json.dumps(meta, sort_keys=True, separators=(",", ":")).encode("ascii")
    if len(header) > MAX_HEADER:
        raise Rejected("oversized_manifest")
    return MAGIC + header + b"\n" + raw


def validate(data, fresh):
    if not data.startswith(MAGIC) or len(data) > MAX_STREAM:
        raise Rejected("invalid_frame")
    end = data.find(b"\n", len(MAGIC), len(MAGIC) + MAX_HEADER + 1)
    if end < 0:
        raise Rejected("missing_manifest")
    header, raw = data[len(MAGIC):end], data[end + 1:]
    meta = json.loads(header)
    age = age_seconds(meta)
    if fresh and age > MAX_HOURS * 3600:
        raise Rejected("stale_snapshot")
    if (not 0 < len(raw) <= MAX_DB or hashlib.sha256(raw).hexdigest() != meta["sha256"]
            or not raw.startswith(b"SQLite format 3\x00") or raw[18:20] != b"\x01\x01"):
        raise Rejected("invalid_snapshot")
    with closing(sqlite3.connect(":memory:")) as db:
        db.deserialize(raw)
        db.executescript("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA query_only=ON;")
        db.execute("SELECT id, text FROM memories LIMIT 0")
        if admin.fingerprint(db) != meta["verified"]:
            raise Rejected("content_mismatch")
    return meta, raw, age


class Blob(ctypes.Structure):
    _fields_ = [("size", ctypes.c_uint32), ("data", ctypes.c_void_p)]


def dpapi(data, *, decrypt=False):
    """Windows current-user scope. No user interaction or machine-wide access."""
    crypt = ctypes.WinDLL("crypt32.dll", winmode=0x800, use_last_error=True)
    free = ctypes.WinDLL("kernel32.dll", winmode=0x800).LocalFree
    free.argtypes, free.restype = [ctypes.c_void_p], ctypes.c_void_p
    fn = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    fn.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
                   ctypes.c_void_p, ctypes.c_uint32, ctypes.POINTER(Blob)]
    fn.restype = ctypes.c_int
    buf = ctypes.create_string_buffer(data, len(data))
    src, dst = Blob(len(data), ctypes.addressof(buf)), Blob()
    try:
        if not fn(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dst)):
            raise Rejected("dpapi_failed")
        return ctypes.string_at(dst.data, dst.size)
    finally:
        ctypes.memset(src.data, 0, src.size)
        if dst.data:
            ctypes.memset(dst.data, 0, dst.size)
            free(dst.data)


def private_store(directory):
    # Python 3.13+ applies a private ACL on Windows when mkdir receives 0700.
    if os.name != "nt" or sys.version_info < (3, 13) or not hasattr(sqlite3.Connection, "deserialize"):
        raise Rejected("requires_windows_python_3_13_with_sqlite_deserialize")
    local = Path.home() / "AppData" / "Local"
    base = local / "SharedMemoryBackups"
    target = directory or base
    if (not local.is_dir() or not target.is_relative_to(base) or ".." in target.parts
            or any(not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", part)
                   for part in target.relative_to(base).parts)):
        raise Rejected("use_private_local_directory")
    path = local
    for part in target.relative_to(local).parts:
        path = path / part
        path.mkdir(mode=0o700, exist_ok=True)
        if (path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
                or (path / ".git").exists() or path.resolve() != path):
            raise Rejected("unsafe_directory")
    return target


def fetch(host, remote_dir=None):
    if not re.fullmatch(r"(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*", host):
        raise Rejected("invalid_host")
    remote_cmd = remote_command(remote_dir)
    ssh = Path(os.environ["SystemRoot"]) / "System32" / "OpenSSH" / "ssh.exe"
    cmd = [str(ssh), "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes",
           "-oClearAllForwardings=yes", "-oForwardAgent=no", "-oConnectTimeout=15",
           "-oConnectionAttempts=1", host, remote_cmd]
    with subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL) as proc:
        timer = threading.Timer(120, proc.kill)
        timer.start()
        try:
            data = proc.stdout.read(MAX_STREAM + 1)
            if len(data) > MAX_STREAM:
                raise Rejected("oversized_stream")
            if proc.wait() != 0:
                raise Rejected("ssh_or_remote_validation_failed")
            return data
        finally:
            timer.cancel()
            if proc.poll() is None:
                proc.kill()


def read_package(path):
    if not path.is_file() or path.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        raise Rejected("invalid_package_file")
    with path.open("rb") as f:
        header = f.read(len(ENVELOPE) + 32)
        ciphertext = bounded(f, MAX_STREAM + MAX_HEADER)
    # Detect file corruption including trailing bytes before calling DPAPI.
    if header != ENVELOPE + hashlib.sha256(ciphertext).digest():
        raise Rejected("damaged_package")
    return dpapi(ciphertext, decrypt=True)


def save(directory, data):
    meta, _, age = validate(data, fresh=True)
    out = directory / (meta["snapshot"] + SUFFIX)
    # Validate the encrypted artifact by actually reading and decrypting it
    # before atomic, no-replace publication. Retries are idempotent.
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        pending = Path(tmp) / "pending"
        with pending.open("xb") as f:
            ciphertext = dpapi(data)
            f.write(ENVELOPE + hashlib.sha256(ciphertext).digest())
            f.write(ciphertext)
            f.flush()
            os.fsync(f.fileno())
        if read_package(pending) != data:
            raise Rejected("encryption_round_trip_failed")
        try:
            os.link(pending, out)
            status = "saved"
        except FileExistsError:
            if read_package(out) != data:
                raise Rejected("existing_package_differs")
            status = "already_saved"
    return {"ok": True, "status": status, "package": out.name, "age_hours": round(age / 3600, 2)}


def inspect(directory, package=None, recover=False):
    if package is None:
        names = sorted(p.name for p in directory.glob("mem-*.sqlite3.dpapi")
                       if valid_name(p.name.removesuffix(SUFFIX)))
        if not names:
            raise Rejected("no_package")
        package = names[-1]
    if not package.endswith(SUFFIX) or not valid_name(package.removesuffix(SUFFIX)):
        raise Rejected("invalid_package_name")
    meta, raw, age = validate(read_package(directory / package), fresh=False)
    if meta["snapshot"] + SUFFIX != package:
        raise Rejected("wrong_package_name")
    fresh = age <= MAX_HOURS * 3600
    result = {"ok": fresh or recover, "verified": True, "fresh": fresh,
              "age_hours": round(age / 3600, 2), "package": package}
    if recover:
        # The operator cannot supply a live destination. Only this explicit
        # operation writes cleartext, in a new private directory, never in place.
        out = directory / ("recovery-" + admin.now().strftime(admin.STAMP))
        out.mkdir(mode=0o700)
        name = meta["snapshot"]
        with (out / name).open("xb") as f:
            f.write(raw)
        admin.publish_json(out / (name + ".json"), meta)
        admin.manifest(out, name)
        result["recovery_dir"] = out.name
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    for name in ("stream", "pull", "receive", "verify", "recover"):
        p = sub.add_parser(name)
        p.add_argument("--dir", type=Path, required=name == "stream")
        if name == "pull":
            p.add_argument("--host", required=True)
            p.add_argument("--remote-dir", help="Remote server directory (env: MEM_OFFSITE_REMOTE_DIR)")
        if name in ("verify", "recover"):
            p.add_argument("--package")
    args = parser.parse_args(argv)
    try:
        if args.action == "stream":
            if sys.stdout.isatty():
                raise Rejected("refuse_terminal")
            sys.stdout.buffer.write(frame(args.dir))
            sys.stdout.buffer.flush()
            return 0
        directory = private_store(args.dir)
        if args.action == "pull":
            result = save(directory, fetch(args.host, args.remote_dir))
        elif args.action == "receive":
            if sys.stdin.isatty():
                raise Rejected("refuse_terminal")
            result = save(directory, bounded(sys.stdin.buffer, MAX_STREAM))
        else:
            result = inspect(directory, args.package, args.action == "recover")
    except Rejected as e:
        result = {"ok": False, "error": str(e)}
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError,
            sqlite3.Error, subprocess.SubprocessError) as e:
        result = {"ok": False, "error": type(e).__name__}
    print(json.dumps(result), file=sys.stderr if args.action == "stream" else sys.stdout)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
