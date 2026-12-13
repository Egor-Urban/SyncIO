# ./server/core/history.py

import json
import time

from server.config import load_config
from server.core.events import publish
from server.core import storage
from server.core.storage import chunk_path, open_store, check_epoch
from server.core.quota import refresh_usage
from server.core.security import checked_path



def snapshot(slot, after=""):
    with open_store() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(slot)
        cursor = connection.execute("SELECT max(cursor) FROM objects WHERE slot = ?", (slot,)).fetchone()[0] or 0
        rows = connection.execute("SELECT heads.path, heads.revision FROM heads WHERE slot = ? AND path > ? ORDER BY path LIMIT 500", (slot, after)).fetchall()

    entries = [dict(row) for row in rows]

    return {"cursor": cursor, "entries": entries, "next": entries[-1]["path"] if len(entries) == 500 else None}



def existing_chunks(slot, ids, epoch):
    with open_store() as connection:
        check_epoch(connection, slot, epoch)
        found = []
        for chunk_id in ids:
            path = chunk_path(slot, chunk_id)
            row = connection.execute("SELECT 1 FROM chunks WHERE slot = ? AND id = ?", (slot, chunk_id)).fetchone()
            if row and path.is_file():
                found.append(chunk_id)

    return {"ids": found}



def collect_history(slot, days=30, versions=20, now=None):
    now = int(time.time()) if now is None else now
    cutoff = now - max(1, days) * 86400
    with open_store() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(slot)
        legacy = connection.execute("SELECT revision, data FROM objects WHERE slot = ? AND mode IS NULL", (slot,)).fetchall()
        for row in legacy:
            body = json.loads(row["data"])
            connection.execute("UPDATE objects SET mode = ?, created = ? WHERE slot = ? AND revision = ?", (body["mode"], now, slot, row["revision"]))
        rows = connection.execute("SELECT cursor, path, revision, base, mode, refs, created FROM objects WHERE slot = ? ORDER BY cursor DESC", (slot,)).fetchall()
        objects = {row["revision"]: row for row in rows}
        keep = set()
        counts = {}
        for row in rows:
            count = counts.get(row["path"], 0)
            if row["created"] >= cutoff and count < max(1, versions):
                keep.add(row["revision"])
            counts[row["path"]] = count + 1
        for row in connection.execute("SELECT revision FROM heads WHERE slot = ?", (slot,)).fetchall():
            keep.add(row["revision"])
        pending = list(keep)
        while pending:
            row = objects.get(pending.pop())
            if row and row["mode"] == "patch" and row["base"] and row["base"] not in keep:
                keep.add(row["base"])
                pending.append(row["base"])

        removed = []
        floor = 0
        for row in rows:
            if row["revision"] not in keep:
                connection.execute("DELETE FROM objects WHERE slot = ? AND revision = ?", (slot, row["revision"]))
                removed.append((row["path"], row["revision"]))
                floor = max(floor, row["cursor"])
        if floor:
            connection.execute("INSERT INTO sync_meta VALUES (?, ?) ON CONFLICT(slot) DO UPDATE SET floor = CASE WHEN sync_meta.floor > excluded.floor THEN sync_meta.floor ELSE excluded.floor END", (slot, floor))
            connection.notify_slot(slot)

        references = set()
        unknown = False
        for revision in keep:
            row = objects.get(revision)
            if row and row["refs"] is None:
                unknown = True
            elif row:
                references.update(json.loads(row["refs"]))
        removed_chunks = []
        if not unknown:
            directory = storage.DATA_DIR / slot / ".chunks"
            for path in directory.glob("*.crypt"):
                connection.execute("INSERT INTO chunks VALUES (?, ?, ?) ON CONFLICT(slot, id) DO NOTHING", (slot, path.stem, int(path.stat().st_mtime)))
            for row in connection.execute("SELECT id FROM chunks WHERE slot = ? AND created < ?", (slot, now - 86400)).fetchall():
                if row["id"] not in references:
                    connection.execute("DELETE FROM chunks WHERE slot = ? AND id = ?", (slot, row["id"]))
                    removed_chunks.append(row["id"])

    with open_store() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(slot)
        row = connection.execute("SELECT vault_name FROM slots WHERE secret_hash = ?", (slot,)).fetchone()
        if row and row["vault_name"]:
            root = storage.DATA_DIR / slot / row["vault_name"]
            for path, revision in removed:
                checked_path(storage.DATA_DIR, root / path / (revision + ".crypt")).unlink(missing_ok=True)
            active = {row["revision"] for row in connection.execute("SELECT revision FROM objects WHERE slot = ?", (slot,)).fetchall()}
            for path in root.glob("**/*.crypt"):
                if path.stem not in active and path.stat().st_mtime < now - 86400:
                    path.unlink(missing_ok=True)
        for chunk_id in removed_chunks:
            if not connection.execute("SELECT 1 FROM chunks WHERE slot = ? AND id = ?", (slot, chunk_id)).fetchone():
                chunk_path(slot, chunk_id).unlink(missing_ok=True)
        refresh_usage(connection, slot, storage.DATA_DIR / slot)
    if removed:
        publish(slot)

    return {"objects": len(removed), "chunks": len(removed_chunks)}



def maintain_history():
    settings = load_config()
    days = max(1, int(settings.get("history_days", 30)))
    versions = max(1, int(settings.get("history_versions", 20)))
    with open_store() as connection:
        slots = connection.execute("SELECT secret_hash FROM slots").fetchall()
    for row in slots:
        collect_history(row["secret_hash"], days, versions)
