# ./server/core/transfers.py

import hmac
import re
import time

from fastapi import HTTPException

from server.core.auth import connect_db
from server.core.security import check_session



def create_transfer(slot, transfer_id, code_hash, share, expires):
    now = int(time.time())
    if not re.fullmatch(r"[a-f0-9]{64}", transfer_id) or not re.fullmatch(r"[a-f0-9]{64}", code_hash) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", share):
        raise HTTPException(400, "Invalid setup transfer")
    expires = now + 300

    with connect_db() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(slot)
        check_session(connection, slot)
        if connection.execute("SELECT 1 FROM slots WHERE secret_hash = ?", (slot,)).fetchone() is None:
            raise HTTPException(404, "Unable to connect")
        connection.execute("DELETE FROM setup_transfers WHERE expires <= ? OR slot = ?", (now, slot))
        if connection.execute("SELECT count(*) FROM setup_transfers").fetchone()[0] >= 1024:
            raise HTTPException(429, "Try again later")
        connection.execute("INSERT INTO setup_transfers VALUES (?, ?, ?, ?, ?, ?)", (transfer_id, slot, code_hash, share, expires, 0))

    return {"expires_at": expires}



def redeem_transfer(transfer_id, proof):
    if not re.fullmatch(r"[a-f0-9]{64}", transfer_id) or not re.fullmatch(r"[a-f0-9]{64}", proof):
        raise HTTPException(404, "Unable to connect")

    share = None
    with connect_db() as connection:
        connection.execute("BEGIN IMMEDIATE")
        row = connection.execute("SELECT slot FROM setup_transfers WHERE id = ?", (transfer_id,)).fetchone()
        if row:
            connection.lock_slot(row["slot"])
            row = connection.execute("SELECT * FROM setup_transfers WHERE id = ?", (transfer_id,)).fetchone()
        if row:
            if row["expires"] <= int(time.time()) or row["attempts"] >= 5:
                connection.execute("DELETE FROM setup_transfers WHERE id = ?", (transfer_id,))
            elif hmac.compare_digest(row["code_hash"], proof):
                share = row["share"]
                connection.execute("DELETE FROM setup_transfers WHERE id = ?", (transfer_id,))
            elif row["attempts"] >= 4:
                connection.execute("DELETE FROM setup_transfers WHERE id = ?", (transfer_id,))
            else:
                connection.execute("UPDATE setup_transfers SET attempts = attempts + 1 WHERE id = ?", (transfer_id,))
    if share is None:
        raise HTTPException(404, "Unable to connect")

    return {"share": share}
