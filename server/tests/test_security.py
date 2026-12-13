# ./server/tests/test_security.py

import asyncio
import hashlib
import json
import logging
import tempfile
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException

from server.core import auth, quota, security, storage, transfers
from server.main import app



async def request(target, path, token="", peer="127.0.0.1", scheme="http", body=None, headers=None):
    messages = []
    data = b"" if body is None else json.dumps(body).encode()
    values = [(b"content-type", b"application/json"), (b"content-length", str(len(data)).encode())]
    if token:
        values.append((b"authorization", ("Bearer " + token).encode()))
    values.extend(headers or [])
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET" if body is None else "POST", "scheme": scheme, "path": path, "raw_path": path.encode(), "query_string": b"", "headers": values, "client": (peer, 12345), "server": ("server", 443)}

    async def receive():
        return {"type": "http.request", "body": data, "more_body": False}

    async def send(message):
        messages.append(message)

    await target(scope, receive, send)
    status = next(message["status"] for message in messages if message["type"] == "http.response.start")
    payload = b"".join(message.get("body", b"") for message in messages if message["type"] == "http.response.body")
    response_headers = dict(next(message["headers"] for message in messages if message["type"] == "http.response.start"))

    return status, payload, response_headers



def object_data(path="note.md", base=None):
    return {"v": 2, "path": path, "revision": str(uuid.uuid4()), "base": base, "mode": "snapshot", "header": "hidden-header", "body": "hidden-body", "chunks": []}



class SecurityTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name)
        self.settings = {"allow_local_http": True, "slot_quota_bytes": 1024 * 1024}
        self.patches = [patch.object(auth, "DB_PATH", self.root / "auth.sqlite3"), patch.object(storage, "DATA_DIR", self.root / "vaults"), patch.object(auth, "load_config", lambda: {}), patch.object(quota, "load_config", lambda: self.settings), patch.object(security, "load_config", lambda: self.settings)]
        for item in self.patches:
            item.start()
        self.secret = auth.create_slot("correct-test-password")
        self.slot = auth.hash_secret(self.secret)
        self.token = auth.login(self.secret, "correct-test-password")["token"]
        auth.initialize_slot(self.slot, "Main", False)


    def tearDown(self):
        for item in reversed(self.patches):
            item.stop()
        self.directory.cleanup()


    def grant(self):
        identity = uuid.uuid4().hex + uuid.uuid4().hex
        proof = hashlib.sha256((identity + ":ABC234").encode()).hexdigest()
        share = "A" * 43
        transfers.create_transfer(self.slot, identity, proof, share, int(time.time()) + 300)

        return identity, proof, share


    def test_transfer_one_use_and_five_attempts(self):
        identity, proof, share = self.grant()
        self.assertEqual(transfers.redeem_transfer(identity, proof)["share"], share)
        with self.assertRaises(HTTPException):
            transfers.redeem_transfer(identity, proof)
        identity, proof, share = self.grant()
        for _ in range(5):
            with self.assertRaises(HTTPException):
                transfers.redeem_transfer(identity, "0" * 64)
        with self.assertRaises(HTTPException):
            transfers.redeem_transfer(identity, proof)


    def test_transfer_expiry_and_credential_revocation(self):
        identity, proof, share = self.grant()
        with auth.connect_db() as connection:
            connection.execute("UPDATE setup_transfers SET expires = 1 WHERE id = ?", (identity,))
        with self.assertRaises(HTTPException):
            transfers.redeem_transfer(identity, proof)
        identity, proof, share = self.grant()
        auth.change_password(self.slot, "another-test-password")
        with self.assertRaises(HTTPException):
            transfers.redeem_transfer(identity, proof)
        self.assertIsNone(auth.get_slot(self.token))


    def test_revoked_session_cannot_commit(self):
        ready = threading.Event()
        proceed = threading.Event()
        result = []

        def write():
            context = security.request_session.set(auth.hash_secret(self.token))
            ready.set()
            proceed.wait(5)
            try:
                storage.put_object(self.slot, "Main", object_data())
                result.append(200)
            except HTTPException as error:
                result.append(error.status_code)
            finally:
                security.request_session.reset(context)

        worker = threading.Thread(target=write)
        worker.start()
        self.assertTrue(ready.wait(5))
        auth.change_password(self.slot, "another-test-password")
        proceed.set()
        worker.join(5)
        self.assertEqual(result, [404])
        self.assertFalse(list(storage.DATA_DIR.rglob("*.crypt")))


    def test_quota_and_failed_batch_cleanup(self):
        first = object_data()
        storage.put_object(self.slot, "Main", first)
        good = object_data("new.md")
        bad = object_data("note.md")
        with self.assertRaises(HTTPException):
            storage.put_batch(self.slot, "Main", [good, bad])
        self.assertFalse((storage.DATA_DIR / self.slot / "Main" / "new.md" / (good["revision"] + ".crypt")).exists())
        self.settings["slot_quota_bytes"] = 1
        with self.assertRaises(HTTPException) as error:
            storage.put_object(self.slot, "Main", object_data("more.md"))
        self.assertEqual(error.exception.status_code, 413)
        self.settings["slot_quota_bytes"] = 10 * 1024 ** 3
        self.settings["slot_object_limit"] = 1
        with self.assertRaises(HTTPException) as error:
            storage.put_object(self.slot, "Main", object_data("limit.md"))
        self.assertEqual(error.exception.status_code, 413)


    def test_paths_symlinks_and_parameterized_queries(self):
        for path in ("../escape", "/absolute", "a/../b", "a\\b", "a/./b", ".. /escape"):
            with self.assertRaises(HTTPException):
                storage.put_object(self.slot, "Main", object_data(path))
        with self.assertRaises(HTTPException):
            auth.initialize_slot(self.slot, ".chunks", False)
        directory = storage.DATA_DIR / self.slot / "Main"
        directory.mkdir(parents=True)
        (directory / "link").symlink_to(self.root, target_is_directory=True)
        with self.assertRaises(HTTPException):
            storage.put_object(self.slot, "Main", object_data("link/escape"))
        body = object_data("quote'; DELETE FROM slots; --.md")
        storage.put_object(self.slot, "Main", body)
        self.assertIsNotNone(auth.get_slot(self.token))
        self.assertIsNone(auth.get_slot("' OR 1=1 --"))


    def test_failed_file_replace_leaves_no_temporary_data(self):
        first = object_data("base")
        collision = storage.DATA_DIR / self.slot / "Main" / "base" / (first["revision"] + ".crypt")
        collision.mkdir(parents=True)
        before = list(storage.DATA_DIR.rglob("*"))
        with self.assertRaises(OSError):
            storage.put_object(self.slot, "Main", first)
        self.assertEqual(list(storage.DATA_DIR.rglob("*")), before)


    def test_legacy_password_hash_is_upgraded(self):
        slot = auth.get_slot(self.token)
        old_hash = auth.hash_password("correct-test-password", slot["salt"], 16384)
        with auth.connect_db() as connection:
            connection.execute("UPDATE slots SET password_hash = ?, password_cost = 16384 WHERE secret_hash = ?", (old_hash, self.slot))
        session = auth.login(self.secret, "correct-test-password")
        self.assertIsNotNone(session)
        updated = auth.get_slot(session["token"])
        self.assertEqual(updated["password_cost"], auth.PASSWORD_COST)
        self.assertNotEqual(updated["password_hash"], old_hash)


    def test_proxy_chain_and_duplicate_authorization(self):
        self.settings["trusted_proxies"] = ["127.0.0.1/32"]
        scope = {"client": ("127.0.0.1", 123), "headers": [(b"x-forwarded-for", b"1.1.1.1, 8.8.8.8")]}
        self.assertEqual(security.forwarded_peer(scope)[0], "8.8.8.8")
        status, body, headers = asyncio.run(request(app, "/session", self.token, headers=[(b"authorization", b"Bearer other")]))
        self.assertEqual(status, 404)


    def test_request_budget_keeps_other_clients_available(self):
        from server.core.request_limits import RequestLimits

        async def run():
            target = security.PrivateAPI()
            target.add_middleware(RequestLimits)
            release = asyncio.Event()
            ready = asyncio.Event()
            count = 0

            @target.get("/slow")
            async def slow():
                nonlocal count
                count += 1
                if count == 8:
                    ready.set()
                await release.wait()

                return {"ok": True}

            @target.get("/ready")
            async def fast():
                return {"ok": True}

            pending = [asyncio.create_task(request(target, "/slow", peer="1.1.1.1")) for _ in range(8)]
            try:
                await asyncio.wait_for(ready.wait(), 2)
                self.assertEqual((await request(target, "/ready", peer="1.1.1.1"))[0], 503)
                self.assertEqual((await request(target, "/ready", peer="2.2.2.2"))[0], 200)
            finally:
                release.set()
                await asyncio.gather(*pending)
            self.assertEqual((await request(target, "/ready", peer="1.1.1.1"))[0], 200)

        asyncio.run(run())


    def test_https_boundaries_and_no_cache(self):
        status, body, headers = asyncio.run(request(app, "/session", self.token, peer="8.8.8.8"))
        self.assertEqual(status, 404)
        status, body, headers = asyncio.run(request(app, "/session", self.token, peer="8.8.8.8", scheme="https"))
        self.assertEqual(status, 200)
        self.assertEqual(headers[b"cache-control"], b"no-store")
        self.assertIn(b"strict-transport-security", headers)
        status, body, headers = asyncio.run(request(app, "/session", self.token, peer="8.8.8.8", headers=[(b"x-forwarded-proto", b"https")]))
        self.assertEqual(status, 404)
        self.settings.update({"allow_local_http": False, "trusted_proxies": ["127.0.0.1/32"]})
        status, body, headers = asyncio.run(request(app, "/session", self.token, headers=[(b"x-forwarded-proto", b"https")]))
        self.assertEqual(status, 200)
        status, body, headers = asyncio.run(request(app, "/session", self.token, headers=[(b"x-forwarded-proto", b"http")]))
        self.assertEqual(status, 404)


    def test_cross_slot_reads_and_body_limits(self):
        body = object_data()
        storage.put_object(self.slot, "Main", body)
        second = auth.create_slot("second-test-password")
        token = auth.login(second, "second-test-password")["token"]
        status, data, headers = asyncio.run(request(app, "/objects/" + body["revision"], token))
        self.assertEqual(status, 404)
        self.assertNotIn(b"hidden-body", data)
        status, data, headers = asyncio.run(request(app, "/session", body={"secret": "x" * 9000, "password": "hidden"}))
        self.assertEqual(status, 404)


    def test_private_errors_and_database_permissions(self):
        target = security.PrivateAPI()

        @target.get("/failure")
        def failure():
            raise RuntimeError("private-name.md secret-password")

        with self.assertLogs(security.log, level=logging.ERROR) as logs:
            status, body, headers = asyncio.run(request(target, "/failure"))
        self.assertEqual(status, 500)
        self.assertNotIn(b"private-name.md", body)
        self.assertNotIn("secret-password", " ".join(logs.output))
        self.assertEqual(auth.DB_PATH.stat().st_mode & 0o777, 0o600)
        self.assertEqual(auth.DB_PATH.parent.stat().st_mode & 0o777, 0o700)


if __name__ == "__main__":
    unittest.main()
