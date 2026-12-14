# ./server/migrate.py

# Version: 1.0.4
# Project: SyncIO
# Developer: Egor Urban

import sqlite3
import sys
import json
import time
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.config import load_config
from server.core.auth import DB_PATH
from server.core.storage import open_store

TABLES = {
    "slots": ["secret_hash", "salt", "password_hash", "vault_name", "encryption", "crypto", "epoch", "login_hash", "data_context", "password_cost"],
    "sessions": ["token_hash", "secret_hash", "expires"],
    "vault_settings": ["slot", "revision", "data"],
    "objects": ["cursor", "slot", "path", "revision", "base", "data", "created", "mode", "refs"],
    "sync_meta": ["slot", "floor"],
    "chunks": ["slot", "id", "created"],
    "heads": ["slot", "path", "revision"],
}



def main():
    if not load_config().get("database_url"):
        raise SystemExit("Set database_url in server/config.json first")
    if not DB_PATH.is_file():
        raise SystemExit("SQLite file is missing")

    source = sqlite3.connect(DB_PATH.resolve().as_uri() + "?mode=ro", uri=True)
    source.row_factory = sqlite3.Row
    source.execute("BEGIN")
    try:
        with open_store() as target:
            target.execute("LOCK TABLE slots, sessions, vault_settings, objects, heads, chunks, sync_meta IN ACCESS EXCLUSIVE MODE")
            for table in TABLES:
                if target.execute(f"SELECT count(*) FROM {table}").fetchone()[0]:
                    raise SystemExit("PostgreSQL tables must be empty")
            target.execute("DELETE FROM setup_transfers")
            target.execute("DELETE FROM slot_usage")

            for table, columns in TABLES.items():
                exists = source.execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)).fetchone()
                if not exists:
                    continue

                column_list = ", ".join(columns)
                placeholders = ", ".join(["?"] * len(columns))
                for row in source.execute(f"SELECT * FROM {table}"):
                    data = dict(row)
                    data.setdefault("epoch", 0)
                    data.setdefault("password_cost", 16384)
                    if table == "objects":
                        body = json.loads(data["data"])
                        data.setdefault("created", int(time.time()))
                        data.setdefault("mode", body["mode"])
                        data.setdefault("refs", json.dumps(body.get("chunks", [])) if body["v"] == 2 else None)
                    values = [data.get(column) for column in columns]
                    target.execute(f"INSERT INTO {table} ({column_list}) VALUES ({placeholders})", values)
            target.execute("SELECT setval(pg_get_serial_sequence('objects', 'cursor'), coalesce(max(cursor), 1), max(cursor) IS NOT NULL) FROM objects")
    finally:
        source.close()
    print("Data copied to PostgreSQL. SQLite was kept.")


if __name__ == "__main__":
    main()
