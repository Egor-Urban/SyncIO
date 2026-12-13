# ./server/core/storage.py

import hashlib
import json
import os
import re
import shutil
import tempfile
import threading
import time
from pathlib import Path
from contextlib import nullcontext

from fastapi import HTTPException

from server.core.auth import connect_db
from server.core.events import publish
from server.core.audit import record_event, record_files
from server.core.security import check_session, checked_path, private_directory
from server.core.quota import refresh_usage, reserve_usage

DATA_DIR = Path(__file__).resolve().parents[1] / "data" / "vaults"
SCHEMA_READY = set()
SCHEMA_LOCK = threading.Lock()



def open_store():
    connection = connect_db()
    with SCHEMA_LOCK:
        if connection.schema_key in SCHEMA_READY:
            return connection

        connection.execute("CREATE TABLE IF NOT EXISTS vault_settings (slot TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL)")
        connection.execute("CREATE TABLE IF NOT EXISTS objects (cursor INTEGER PRIMARY KEY AUTOINCREMENT, slot TEXT NOT NULL, path TEXT NOT NULL, revision TEXT NOT NULL, base TEXT, data TEXT NOT NULL, UNIQUE(slot, revision))")
        connection.execute("CREATE TABLE IF NOT EXISTS heads (slot TEXT NOT NULL, path TEXT NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(slot, path))")
        connection.execute("CREATE INDEX IF NOT EXISTS object_cursor ON objects(slot, cursor)")
        for name, kind in [("created", "BIGINT NOT NULL DEFAULT 0"), ("mode", "TEXT"), ("refs", "TEXT")]:
            if hasattr(connection, "connection"):
                connection.execute(f"ALTER TABLE objects ADD COLUMN IF NOT EXISTS {name} {kind}")
            else:
                columns = [row["name"] for row in connection.execute("PRAGMA table_info(objects)")]
                if name not in columns:
                    connection.execute(f"ALTER TABLE objects ADD COLUMN {name} {kind}")
        connection.execute("CREATE TABLE IF NOT EXISTS sync_meta (slot TEXT PRIMARY KEY, floor BIGINT NOT NULL DEFAULT 0)")
        connection.execute("CREATE TABLE IF NOT EXISTS chunks (slot TEXT NOT NULL, id TEXT NOT NULL, created BIGINT NOT NULL, PRIMARY KEY(slot, id))")
        connection.execute("CREATE TABLE IF NOT EXISTS slot_usage (slot TEXT PRIMARY KEY, bytes BIGINT NOT NULL, objects_count BIGINT NOT NULL DEFAULT 0)")
        if hasattr(connection, "connection"):
            column = connection.execute("SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'slot_usage' AND column_name = 'objects_count'").fetchone()
            connection.execute("ALTER TABLE slot_usage ADD COLUMN IF NOT EXISTS objects_count BIGINT NOT NULL DEFAULT 0")
            if not column:
                connection.execute("UPDATE slot_usage SET objects_count = (SELECT count(*) FROM objects WHERE objects.slot = slot_usage.slot)")
        else:
            columns = [row["name"] for row in connection.execute("PRAGMA table_info(slot_usage)")]
            if "objects_count" not in columns:
                connection.execute("ALTER TABLE slot_usage ADD COLUMN objects_count BIGINT NOT NULL DEFAULT 0")
                connection.execute("UPDATE slot_usage SET objects_count = (SELECT count(*) FROM objects WHERE objects.slot = slot_usage.slot)")
        connection.commit()
        SCHEMA_READY.add(connection.schema_key)

    return connection


def get_settings(slot):
    with open_store() as connection:
        row = connection.execute("SELECT revision, data FROM vault_settings WHERE slot = ?", (slot,)).fetchone()
    if row is None:
        return {"revision": 0, "data": None}

    return {"revision": row["revision"], "data": json.loads(row["data"])}


def save_settings(slot, expected, data, epoch=0):
    if len(json.dumps(data)) > 512 * 1024:
        raise HTTPException(413, "Sync settings are too large")
    with open_store() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(slot)
        check_epoch(connection, slot, epoch)
        row = connection.execute("SELECT revision FROM vault_settings WHERE slot = ?", (slot,)).fetchone()
        revision = row[0] if row else 0
        if revision != expected:
            raise HTTPException(409, "Settings changed")

        connection.execute("INSERT INTO vault_settings VALUES (?, ?, ?) ON CONFLICT(slot) DO UPDATE SET revision = excluded.revision, data = excluded.data", (slot, revision + 1, json.dumps(data)))
        connection.notify_slot(slot)

    publish(slot)
    record_event(slot, "Sync settings changed")

    return {"revision": revision + 1, "data": data}


def check_path(path):
    if len(path) > 2048 or len(path.split("/")) > 64:
        raise HTTPException(400, "Invalid path")

    for part in path.split("/"):
        if part in ("", ".", "..") or part.rstrip(" .") != part or len(part.encode("utf-8")) > 255:
            raise HTTPException(400, "Invalid path")

        for char in part:
            if ord(char) < 32 or char in "\\:<>\"|?*":
                raise HTTPException(400, "Invalid path")


def put_object(slot, vault_name, body, transaction=None, actions=None, written=None):
    path = body["path"]
    revision = body["revision"]
    check_path(path)
    if not re.fullmatch(r"[a-f0-9-]{36}", revision):
        raise HTTPException(400, "Invalid revision")

    data = json.dumps(body, separators=(",", ":"), sort_keys=True)
    if len(data) > 9 * 1024 * 1024:
        raise HTTPException(413, "File is too large")

    with (nullcontext(transaction) if transaction else open_store()) as connection:
        if transaction is None:
            connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(slot)
        check_epoch(connection, slot, body.get("epoch", 0))
        old = connection.execute("SELECT data FROM objects WHERE slot = ? AND revision = ?", (slot, revision)).fetchone()
        if old:
            if old[0] != data:
                raise HTTPException(409, "Revision already used")

            return {"revision": revision}

        head = connection.execute("SELECT heads.revision, objects.mode FROM heads JOIN objects ON objects.slot = heads.slot AND objects.revision = heads.revision WHERE heads.slot = ? AND heads.path = ?", (slot, path)).fetchone()
        current = head[0] if head else None
        if current != body["base"]:
            raise HTTPException(409, "File changed")
        previous_mode = head[1] if head else None
        if head and previous_mode is None:
            previous = connection.execute("SELECT data FROM objects WHERE slot = ? AND revision = ?", (slot, current)).fetchone()
            previous_mode = json.loads(previous[0])["mode"]

        if body["mode"] == "patch" and not current:
            raise HTTPException(400, "Base revision is missing")

        refs = body.get("chunks") if body["v"] == 2 else None
        if refs is not None:
            for chunk_id in refs:
                found = connection.execute("SELECT 1 FROM chunks WHERE slot = ? AND id = ?", (slot, chunk_id)).fetchone()
                if not found or not chunk_path(slot, chunk_id).is_file():
                    raise HTTPException(424, "Upload the missing blocks again")

        root = DATA_DIR / slot / vault_name
        target = checked_path(DATA_DIR, root / path / (revision + ".crypt"))
        reserve_usage(connection, slot, DATA_DIR / slot, 2 * len(data.encode("utf-8")), objects=1)
        private_directory(DATA_DIR)
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        temp_path = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=target.parent, delete=False) as handle:
                temp_path = handle.name
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_path, target)
        finally:
            if temp_path:
                Path(temp_path).unlink(missing_ok=True)
        if written is not None:
            written.append((target, revision))
        connection.execute("INSERT INTO objects (slot, path, revision, base, data, created, mode, refs) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", (slot, path, revision, body["base"], data, int(time.time()), body["mode"], json.dumps(refs) if refs is not None else None))
        connection.execute("INSERT INTO heads VALUES (?, ?, ?) ON CONFLICT(slot, path) DO UPDATE SET revision = excluded.revision", (slot, path, revision))
        connection.notify_slot(slot)

    action = "created"
    if body["mode"] == "delete":
        if head and previous_mode != "delete":
            action = "deleted"
        else:
            action = None
    elif head and previous_mode != "delete":
        action = "updated"
    if transaction is None:
        publish(slot)
        if action:
            record_files(slot, [action])
    elif actions is not None and action:
        actions.append(action)

    return {"revision": revision}


def read_object(slot, revision):
    with open_store() as connection:
        row = connection.execute("SELECT data FROM objects WHERE slot = ? AND revision = ?", (slot, revision)).fetchone()
    if row is None:
        raise HTTPException(404, "Unable to connect")

    return json.loads(row[0])


def changes(slot, after):
    with open_store() as connection:
        meta = connection.execute("SELECT floor FROM sync_meta WHERE slot = ?", (slot,)).fetchone()
        if meta and after < meta["floor"]:
            raise HTTPException(409, "Snapshot is needed")
        latest = connection.execute("SELECT max(cursor) FROM objects WHERE slot = ?", (slot,)).fetchone()[0] or 0
        if after < 0 or after > latest:
            raise HTTPException(409, "Change log was reset")

        rows = connection.execute("SELECT cursor, path, revision FROM objects WHERE slot = ? AND cursor > ? ORDER BY cursor LIMIT 500", (slot, after)).fetchall()

    return [dict(row) for row in rows]



def put_batch(slot, vault_name, objects):
    actions = []
    written = []
    try:
        with open_store() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.lock_slot(slot)
            results = []
            for body in objects:
                results.append(put_object(slot, vault_name, body, connection, actions, written))
    except Exception:
        with open_store() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.lock_slot(slot)
            for path, revision in written:
                if not connection.execute("SELECT 1 FROM objects WHERE slot = ? AND revision = ?", (slot, revision)).fetchone():
                    checked_path(DATA_DIR, path).unlink(missing_ok=True)
                    parent = path.parent
                    root = DATA_DIR / slot
                    while parent != root and parent.is_relative_to(root):
                        try:
                            parent.rmdir()
                        except OSError:
                            break
                        parent = parent.parent
        raise

    publish(slot)
    record_files(slot, actions)

    return results



def chunk_path(slot, chunk_id):
    if not re.fullmatch(r"[a-f0-9]{64}", chunk_id):
        raise HTTPException(400, "Invalid chunk")

    return DATA_DIR / slot / ".chunks" / (chunk_id + ".crypt")


def put_chunk(slot, chunk_id, data, epoch=0):
    if hashlib.sha256(data.encode()).hexdigest() != chunk_id:
        raise HTTPException(400, "Chunk check failed")

    with open_store() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(slot)
        check_epoch(connection, slot, epoch)
        path = chunk_path(slot, chunk_id)
        checked_path(DATA_DIR, path)
        if path.is_file() and connection.execute("SELECT 1 FROM chunks WHERE slot = ? AND id = ?", (slot, chunk_id)).fetchone():
            connection.execute("UPDATE chunks SET created = ? WHERE slot = ? AND id = ?", (int(time.time()), slot, chunk_id))

            return {"id": chunk_id}

        reserve_usage(connection, slot, DATA_DIR / slot, len(data.encode("utf-8")))
        private_directory(DATA_DIR)
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        temp_path = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as handle:
                temp_path = handle.name
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_path, path)
        finally:
            if temp_path:
                Path(temp_path).unlink(missing_ok=True)
        connection.execute("INSERT INTO chunks VALUES (?, ?, ?) ON CONFLICT(slot, id) DO UPDATE SET created = excluded.created", (slot, chunk_id, int(time.time())))

    return {"id": chunk_id}


def read_chunk(slot, chunk_id):
    path = checked_path(DATA_DIR, chunk_path(slot, chunk_id))
    if not path.is_file():
        raise HTTPException(404, "Unable to connect")

    return {"data": path.read_text(encoding="utf-8")}



def check_epoch(connection, slot, epoch):
    check_session(connection, slot)
    row = connection.execute("SELECT epoch FROM slots WHERE secret_hash = ?", (slot,)).fetchone()
    if row is None:
        raise HTTPException(404, "Unable to connect")
    if row["epoch"] != epoch:
        raise HTTPException(412, "Vault encryption changed")


def enable_encryption(slot, expected_epoch, crypto, settings, expected_revision):
    with open_store() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(slot)
        row = connection.execute("SELECT * FROM slots WHERE secret_hash = ?", (slot,)).fetchone()
        check_session(connection, slot)
        if row is None:
            raise HTTPException(404, "Unable to connect")
        if row["encryption"]:
            if row["epoch"] == expected_epoch + 1 and json.loads(row["crypto"]) == crypto:
                return row

            raise HTTPException(409, "Encryption is already enabled")
        if row["vault_name"] is None or row["epoch"] != expected_epoch:
            raise HTTPException(409, "Vault settings changed")

        previous = connection.execute("SELECT revision FROM vault_settings WHERE slot = ?", (slot,)).fetchone()
        revision = previous["revision"] if previous else 0
        if revision != expected_revision:
            raise HTTPException(409, "Sync settings changed")

        heads = connection.execute("SELECT objects.data FROM heads JOIN objects ON heads.slot = objects.slot AND heads.revision = objects.revision WHERE heads.slot = ?", (slot,)).fetchall()
        for head in heads:
            if json.loads(head["data"])["mode"] != "delete":
                raise HTTPException(409, "Remove all synced files from the server first")

        directory = DATA_DIR / slot
        if directory.exists():
            shutil.rmtree(directory)
        revision += 1
        connection.execute("DELETE FROM heads WHERE slot = ?", (slot,))
        connection.execute("DELETE FROM objects WHERE slot = ?", (slot,))
        connection.execute("DELETE FROM chunks WHERE slot = ?", (slot,))
        connection.execute("DELETE FROM sync_meta WHERE slot = ?", (slot,))
        connection.execute("DELETE FROM slot_usage WHERE slot = ?", (slot,))
        connection.execute("DELETE FROM setup_transfers WHERE slot = ?", (slot,))
        connection.execute("INSERT INTO vault_settings VALUES (?, ?, ?) ON CONFLICT(slot) DO UPDATE SET revision = excluded.revision, data = excluded.data", (slot, revision, json.dumps(settings)))
        connection.execute("UPDATE slots SET encryption = 1, crypto = ?, epoch = epoch + 1 WHERE secret_hash = ?", (json.dumps(crypto), slot))
        result = connection.execute("SELECT * FROM slots WHERE secret_hash = ?", (slot,)).fetchone()
        connection.notify_slot(slot)

    publish(slot)

    record_event(slot, "Encryption enabled")

    return result
