#!/bin/sh
set -eu
umask 077

BASE_DIR="${MEM_SERVER_DIR:-$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)}"
PYTHON_BIN="${MEM_PYTHON:-$BASE_DIR/venv/bin/python}"
if [ ! -x "$PYTHON_BIN" ]; then
  if [ -x "$BASE_DIR/.venv/bin/python" ]; then
    PYTHON_BIN="$BASE_DIR/.venv/bin/python"
  else
    PYTHON_BIN="${MEM_PYTHON:-python3}"
  fi
fi

DB_PATH="${MEM_DB:-$BASE_DIR/data/memory.db}"
BACKUP_DIR="${MEM_BACKUP_DIR:-$BASE_DIR/backups/verified}"
KEEP_DAYS="${MEM_BACKUP_KEEP_DAYS:-14}"

cd "$BASE_DIR"
exec "$PYTHON_BIN" -B memory_admin.py backup --db "$DB_PATH" --dir "$BACKUP_DIR" --keep-days "$KEEP_DAYS"
