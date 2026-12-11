# ./server/core/auth.py

import hashlib
import hmac
import secrets
import sqlite3
import time
from pathlib import Path

DB_PATH = Path(__file__).resolve().parents[1] / "data" / "auth.sqlite3"
TOKEN_SECONDS = 3600




def connect_db():
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    connection = sqlite3.connect(DB_PATH)
    connection.row_factory = sqlite3.Row
    connection.execute("CREATE TABLE IF NOT EXISTS slots (secret_hash TEXT PRIMARY KEY, salt TEXT NOT NULL, password_hash TEXT NOT NULL, vault_name TEXT, encryption INTEGER NOT NULL DEFAULT 0)")
    connection.execute("CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, secret_hash TEXT NOT NULL, expires INTEGER NOT NULL)")

    return connection



def hash_secret(value):
    return hashlib.sha256(value.encode()).hexdigest()



def hash_password(password, salt):
    return hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1).hex()



def create_slot(password):
    secret = secrets.token_urlsafe(32)
    salt = secrets.token_hex(16)
    password_hash = hash_password(password, salt)
    with connect_db() as connection:
        connection.execute("INSERT INTO slots (secret_hash, salt, password_hash) VALUES (?, ?, ?)", (hash_secret(secret), salt, password_hash))

    return secret



def login(secret, password):
    secret_hash = hash_secret(secret)
    with connect_db() as connection:
        slot = connection.execute("SELECT * FROM slots WHERE secret_hash = ?", (secret_hash,)).fetchone()
        salt = slot["salt"] if slot else "00" * 16
        expected_hash = slot["password_hash"] if slot else "00" * 64
        valid = hmac.compare_digest(hash_password(password, salt), expected_hash)
        if not valid or slot is None:
            return None

        token = secrets.token_urlsafe(32)
        expires = int(time.time()) + TOKEN_SECONDS
        connection.execute("DELETE FROM sessions WHERE expires <= ?", (int(time.time()),))
        connection.execute("INSERT INTO sessions VALUES (?, ?, ?)", (hash_secret(token), secret_hash, expires))

    return {"token": token, "expires_at": expires}



def get_slot(token):
    with connect_db() as connection:
        slot = connection.execute("SELECT slots.* FROM slots JOIN sessions USING (secret_hash) WHERE token_hash = ? AND expires > ?", (hash_secret(token), int(time.time()))).fetchone()

    return slot



def initialize_slot(secret_hash, vault_name, encryption):
    with connect_db() as connection:
        connection.execute("UPDATE slots SET vault_name = ?, encryption = ? WHERE secret_hash = ? AND vault_name IS NULL", (vault_name, int(encryption), secret_hash))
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
        result = connection.execute("UPDATE slots SET salt = ?, password_hash = ? WHERE secret_hash = ?", (salt, password_hash, secret_hash))
        connection.execute("DELETE FROM sessions WHERE secret_hash = ?", (secret_hash,))

    return result.rowcount == 1


def delete_slot(secret_hash):
    with connect_db() as connection:
        connection.execute("DELETE FROM sessions WHERE secret_hash = ?", (secret_hash,))
        result = connection.execute("DELETE FROM slots WHERE secret_hash = ?", (secret_hash,))

    return result.rowcount == 1
