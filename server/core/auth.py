# ./server/core/auth.py

import hashlib
import hmac
import json
import secrets
import shutil
import sqlite3
import time
import threading
import re
from pathlib import Path

from server.config import load_config
from server.core.database import PostgresConnection
from server.core.events import publish
from server.core.audit import record_event
from server.core.security import check_session, private_directory

DB_PATH = Path(__file__).resolve().parents[1] / "data" / "auth.sqlite3"
TOKEN_SECONDS = 3600
PASSWORD_COST = 131072
SCHEMA_READY = set()
SCHEMA_LOCK = threading.Lock()



def connect_db():
    database_url = load_config().get("database_url")
    if database_url:
        connection = PostgresConnection(database_url)
    else:
        private_directory(DB_PATH.parent)
        if DB_PATH.is_symlink():
            raise ValueError("Database file must not be a link")
        connection = sqlite3.connect(DB_PATH, factory=StoreConnection)
        DB_PATH.chmod(0o600)
        connection.row_factory = sqlite3.Row
    connection.schema_key = database_url or str(DB_PATH)
    with SCHEMA_LOCK:
        if connection.schema_key in SCHEMA_READY:
            return connection

        connection.execute("CREATE TABLE IF NOT EXISTS slots (secret_hash TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL, vault_name TEXT, encryption INTEGER NOT NULL DEFAULT 0)")
        if database_url:
            connection.execute("ALTER TABLE slots ADD COLUMN IF NOT EXISTS crypto TEXT")
        else:
            columns = [row["name"] for row in connection.execute("PRAGMA table_info(slots)")]
            if "crypto" not in columns:
                connection.execute("ALTER TABLE slots ADD COLUMN crypto TEXT")
        if database_url:
            connection.execute("ALTER TABLE slots ADD COLUMN IF NOT EXISTS epoch INTEGER NOT NULL DEFAULT 0")
        else:
            columns = [row["name"] for row in connection.execute("PRAGMA table_info(slots)")]
            if "epoch" not in columns:
                connection.execute("ALTER TABLE slots ADD COLUMN epoch INTEGER NOT NULL DEFAULT 0")
        connection.execute("CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, expires BIGINT NOT NULL)")
        for column in ("login_hash", "data_context"):
            if database_url:
                connection.execute(f"ALTER TABLE slots ADD COLUMN IF NOT EXISTS {column} TEXT")
            else:
                columns = [row["name"] for row in connection.execute("PRAGMA table_info(slots)")]
                if column not in columns:
                    connection.execute(f"ALTER TABLE slots ADD COLUMN {column} TEXT")
        connection.execute("CREATE UNIQUE INDEX IF NOT EXISTS slot_login ON slots(login_hash)")
        if database_url:
            connection.execute("ALTER TABLE slots ADD COLUMN IF NOT EXISTS password_cost INTEGER NOT NULL DEFAULT 16384")
        else:
            columns = [row["name"] for row in connection.execute("PRAGMA table_info(slots)")]
            if "password_cost" not in columns:
                connection.execute("ALTER TABLE slots ADD COLUMN password_cost INTEGER NOT NULL DEFAULT 16384")
        connection.execute("CREATE TABLE IF NOT EXISTS setup_transfers (id TEXT PRIMARY KEY, slot TEXT NOT NULL, code_hash TEXT NOT NULL, share TEXT NOT NULL, expires BIGINT NOT NULL, attempts INTEGER NOT NULL)")
        connection.execute("CREATE INDEX IF NOT EXISTS session_expiry ON sessions(expires)")
        connection.commit()
        SCHEMA_READY.add(connection.schema_key)

    return connection



def hash_secret(value):
    return hashlib.sha256(value.encode()).hexdigest()



def hash_password(password, salt, cost=PASSWORD_COST):
    return hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=cost, r=8, p=1, maxmem=256 * 1024 * 1024).hex()



def create_slot(password):
    secret = secrets.token_urlsafe(32)
    salt = secrets.token_hex(16)
    password_hash = hash_password(password, salt)
    with connect_db() as connection:
        connection.execute("INSERT INTO slots (secret_hash, salt, password_hash, password_cost) VALUES (?, ?, ?, ?)", (hash_secret(secret), salt, password_hash, PASSWORD_COST))

    record_event(hash_secret(secret), "Slot created")

    return secret



def login(secret, password):
    secret_hash = hash_secret(secret)
    with connect_db() as connection:
        slot = connection.execute("SELECT * FROM slots WHERE login_hash = ? OR (login_hash IS NULL AND secret_hash = ?)", (secret_hash, secret_hash)).fetchone()
        salt = slot["salt"] if slot else "00" * 16
        expected_hash = slot["password_hash"] if slot else "00" * 64
        cost = slot["password_cost"] if slot else PASSWORD_COST
        if cost not in (16384, PASSWORD_COST):
            return None

        valid = hmac.compare_digest(hash_password(password, salt, cost), expected_hash)
        if not valid or slot is None:
            return None

        upgraded = hash_password(password, salt) if cost != PASSWORD_COST else expected_hash

        connection.execute("BEGIN IMMEDIATE")
        slot_id = slot["secret_hash"]
        connection.lock_slot(slot_id)
        current = connection.execute("SELECT * FROM slots WHERE secret_hash = ?", (slot_id,)).fetchone()
        if current is None or (current["login_hash"] or slot_id) != secret_hash or current["salt"] != salt or current["password_hash"] != expected_hash:
            return None
        if cost != PASSWORD_COST:
            connection.execute("UPDATE slots SET password_hash = ?, password_cost = ? WHERE secret_hash = ?", (upgraded, PASSWORD_COST, slot_id))

        token = secrets.token_urlsafe(32)
        expires = int(time.time()) + TOKEN_SECONDS
        connection.execute("DELETE FROM sessions WHERE expires <= ?", (int(time.time()),))
        connection.execute("INSERT INTO sessions VALUES (?, ?, ?)", (hash_secret(token), slot_id, expires))

    record_event(slot_id, "Logged in; session opened")

    return {"token": token, "expires_at": expires}



def get_slot(token):
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", token):
        return None

    with connect_db() as connection:
        slot = connection.execute("SELECT slots.* FROM slots JOIN sessions USING (secret_hash) WHERE token_hash = ? AND expires > ?", (hash_secret(token), int(time.time()))).fetchone()

    return slot



def initialize_slot(secret_hash, vault_name, encryption, crypto=None, settings=None):
    from fastapi import HTTPException

    from server.core.storage import open_store

    if not isinstance(vault_name, str) or vault_name.lower() in (".", "..", ".chunks") or not vault_name.strip() or vault_name.rstrip(" .") != vault_name or len(vault_name.encode("utf-8")) > 255 or any(ord(char) < 32 or char in "/\\:<>\"|?*" for char in vault_name):
        raise HTTPException(400, "Invalid vault name")
    if settings is not None and len(json.dumps(settings)) > 512 * 1024:
        raise HTTPException(413, "Sync settings are too large")

    with open_store() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(secret_hash)
        slot = connection.execute("SELECT * FROM slots WHERE secret_hash = ?", (secret_hash,)).fetchone()
        check_session(connection, secret_hash)
        if slot is None:
            raise HTTPException(404, "Unable to connect")

        first_setup = slot["vault_name"] is None
        connection.execute("UPDATE slots SET vault_name = ?, encryption = ?, crypto = ? WHERE secret_hash = ? AND vault_name IS NULL", (vault_name, int(encryption), json.dumps(crypto), secret_hash))
        if encryption and crypto:
            connection.execute("UPDATE slots SET crypto = ? WHERE secret_hash = ? AND vault_name = ? AND encryption = 1 AND (crypto IS NULL OR crypto = 'null')", (json.dumps(crypto), secret_hash, vault_name))
        if first_setup and settings is not None:
            connection.execute("INSERT INTO vault_settings VALUES (?, ?, ?)", (secret_hash, 1, json.dumps(settings)))
        slot = connection.execute("SELECT * FROM slots WHERE secret_hash = ?", (secret_hash,)).fetchone()

    return slot



def logout(token):
    with connect_db() as connection:
        connection.execute("DELETE FROM sessions WHERE token_hash = ?", (hash_secret(token),))



def list_slots():
    with connect_db() as connection:
        slots = connection.execute("SELECT secret_hash, vault_name FROM slots ORDER BY rowid").fetchall()

    return slots


def change_password(secret_hash, password):
    salt = secrets.token_hex(16)
    password_hash = hash_password(password, salt)
    with connect_db() as connection:
        connection.lock_slot(secret_hash)
        result = connection.execute("UPDATE slots SET salt = ?, password_hash = ?, password_cost = ? WHERE secret_hash = ?", (salt, password_hash, PASSWORD_COST, secret_hash))
        connection.execute("DELETE FROM sessions WHERE secret_hash = ?", (secret_hash,))
        connection.execute("DELETE FROM setup_transfers WHERE slot = ?", (secret_hash,))
        connection.notify_slot(secret_hash)

    publish(secret_hash)
    if result.rowcount == 1:
        record_event(secret_hash, "Password changed; all sessions revoked")

    return result.rowcount == 1


def change_secret(secret_hash, current_secret):
    new_secret = secrets.token_urlsafe(32)
    with connect_db() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(secret_hash)
        slot = connection.execute("SELECT * FROM slots WHERE secret_hash = ?", (secret_hash,)).fetchone()
        if slot is None:
            return None
        if not hmac.compare_digest(slot["login_hash"] or secret_hash, hash_secret(current_secret)):
            raise ValueError("Current secret is not correct")

        context = slot["data_context"] or current_secret
        connection.execute("UPDATE slots SET login_hash = ?, data_context = ? WHERE secret_hash = ?", (hash_secret(new_secret), context, secret_hash))
        connection.execute("DELETE FROM sessions WHERE secret_hash = ?", (secret_hash,))
        connection.execute("DELETE FROM setup_transfers WHERE slot = ?", (secret_hash,))
        connection.notify_slot(secret_hash)

    publish(secret_hash)
    record_event(secret_hash, "Secret changed; all sessions revoked")

    return new_secret


def delete_slot(secret_hash):
    from server.core import storage

    with storage.open_store() as connection:
        connection.execute("BEGIN IMMEDIATE")
        connection.lock_slot(secret_hash)
        connection.execute("DELETE FROM sessions WHERE secret_hash = ?", (secret_hash,))
        connection.execute("DELETE FROM setup_transfers WHERE slot = ?", (secret_hash,))
        result = connection.execute("DELETE FROM slots WHERE secret_hash = ?", (secret_hash,))
        for query in ("DELETE FROM objects WHERE slot = ?", "DELETE FROM heads WHERE slot = ?", "DELETE FROM vault_settings WHERE slot = ?", "DELETE FROM chunks WHERE slot = ?", "DELETE FROM sync_meta WHERE slot = ?", "DELETE FROM slot_usage WHERE slot = ?"):
            connection.execute(query, (secret_hash,))
        connection.notify_slot(secret_hash)

    publish(secret_hash)
    directory = storage.DATA_DIR / secret_hash
    if directory.exists():
        shutil.rmtree(directory)
    if result.rowcount == 1:
        record_event(secret_hash, "Slot deleted; all sessions revoked")

    return result.rowcount == 1



class StoreConnection(sqlite3.Connection):
    def lock_slot(self, slot):
        pass


    def notify_slot(self, slot):
        pass


    def __exit__(self, *args):
        try:
            return super().__exit__(*args)
        finally:
            self.close()
