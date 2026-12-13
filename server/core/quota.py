# ./server/core/quota.py

import shutil

from fastapi import HTTPException

from server.config import load_config
from server.core.security import checked_path



def current_usage(connection, slot, directory):
    row = connection.execute("SELECT bytes, objects_count FROM slot_usage WHERE slot = ?", (slot,)).fetchone()
    if row:
        return row[0], row[1]

    return refresh_usage(connection, slot, directory)



def refresh_usage(connection, slot, directory):
    if not connection.execute("SELECT 1 FROM slots WHERE secret_hash = ?", (slot,)).fetchone():
        connection.execute("DELETE FROM slot_usage WHERE slot = ?", (slot,))

        return 0, 0

    used = connection.execute("SELECT coalesce(sum(length(data)), 0) FROM objects WHERE slot = ?", (slot,)).fetchone()[0]
    if directory.exists():
        for path in directory.rglob("*.crypt"):
            checked_path(directory, path)
            if path.is_file():
                used += path.stat().st_size
    count = connection.execute("SELECT count(*) FROM objects WHERE slot = ?", (slot,)).fetchone()[0]
    connection.execute("INSERT INTO slot_usage (slot, bytes, objects_count) VALUES (?, ?, ?) ON CONFLICT(slot) DO UPDATE SET bytes = excluded.bytes, objects_count = excluded.objects_count", (slot, used, count))

    return used, count



def reserve_usage(connection, slot, directory, extra, objects=0):
    used, count = current_usage(connection, slot, directory)
    limit = int(load_config().get("slot_quota_bytes", 10 * 1024 * 1024 * 1024))
    object_limit = int(load_config().get("slot_object_limit", 100000))
    if extra < 0 or used + extra > limit or count + objects > object_limit:
        raise HTTPException(413, "Slot storage limit reached")
    parent = directory
    while not parent.exists():
        parent = parent.parent
    if shutil.disk_usage(parent).free < extra + 64 * 1024 * 1024:
        raise HTTPException(507, "Not enough server storage")
    connection.execute("UPDATE slot_usage SET bytes = bytes + ?, objects_count = objects_count + ? WHERE slot = ?", (extra, objects, slot))
