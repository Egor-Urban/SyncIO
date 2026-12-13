# ./server/core/request_limits.py

import threading
import time
import asyncio
from collections import OrderedDict, deque
from contextlib import contextmanager

from fastapi import HTTPException
from starlette.responses import JSONResponse

BODY_LIMIT = 16 * 1024 * 1024
LOGIN_BODY_LIMIT = 8192



class LoginLimits:
    def __init__(self, per_client=30, total=120, window=60, workers=2):
        self.per_client = per_client
        self.total = total
        self.window = window
        self.clients = OrderedDict()
        self.attempts = deque()
        self.lock = threading.Lock()
        self.workers = threading.BoundedSemaphore(workers)


    @contextmanager
    def attempt(self, client):
        now = time.monotonic()
        with self.lock:
            while self.attempts and self.attempts[0] <= now - self.window:
                self.attempts.popleft()
            attempts = self.clients.pop(client, deque())
            while attempts and attempts[0] <= now - self.window:
                attempts.popleft()
            allowed = len(attempts) < self.per_client and len(self.attempts) < self.total
            if allowed:
                attempts.append(now)
                self.attempts.append(now)
            self.clients[client] = attempts
            while len(self.clients) > 4096:
                self.clients.popitem(last=False)

        active = allowed and self.workers.acquire(blocking=False)
        try:
            yield active
        finally:
            if active:
                self.workers.release()


class RequestLimits:
    def __init__(self, app):
        self.app = app
        self.workers = threading.BoundedSemaphore(16)
        self.peers = {}
        self.lock = threading.Lock()


    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)

            return

        if not self.workers.acquire(blocking=False):
            response = JSONResponse(status_code=503, content={"detail": "Try again later"})
            await response(scope, receive, send)

            return

        peer = scope.get("client")
        peer = peer[0] if peer else "unknown"
        with self.lock:
            allowed = self.peers.get(peer, 0) < 8
            if allowed:
                self.peers[peer] = self.peers.get(peer, 0) + 1
        if not allowed:
            self.workers.release()
            response = JSONResponse(status_code=503, content={"detail": "Try again later"})
            await response(scope, receive, send)

            return

        try:
            await self.handle_request(scope, receive, send)
        finally:
            self.workers.release()
            with self.lock:
                self.peers[peer] -= 1
                if not self.peers[peer]:
                    del self.peers[peer]


    async def handle_request(self, scope, receive, send):
        if len(scope["headers"]) > 100 or sum(len(name) + len(value) for name, value in scope["headers"]) > 16384:
            response = JSONResponse(status_code=404, content={"detail": "Unable to connect"})
            await response(scope, receive, send)

            return

        small_body = scope["path"] in ("/session", "/transfers", "/transfers/redeem")
        limit = LOGIN_BODY_LIMIT if small_body else BODY_LIMIT
        for name, value in scope["headers"]:
            if name.lower() == b"content-length":
                try:
                    valid = 0 <= int(value) <= limit
                except ValueError:
                    valid = False
                if not valid:
                    response = JSONResponse(status_code=404, content={"detail": "Unable to connect"})
                    await response(scope, receive, send)

                    return

        if scope["method"] in ("POST", "PUT", "PATCH", "DELETE") and not (scope["path"] in ("/session", "/transfers/redeem") and scope["method"] == "POST"):
            from server.core.auth import get_slot

            headers = dict(scope["headers"])
            scheme, _, token = headers.get(b"authorization", b"").partition(b" ")
            slot = None
            if scheme.lower() == b"bearer" and token:
                try:
                    slot = await asyncio.to_thread(get_slot, token.decode("ascii"))
                except UnicodeDecodeError:
                    pass
            if slot is None or slot["data_context"] and headers.get(b"x-syncio-data-context") != b"1":
                response = JSONResponse(status_code=404, content={"detail": "Unable to connect"})
                await response(scope, receive, send)

                return

        size = 0
        deadline = time.monotonic() + 15

        async def read_body():
            nonlocal size
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise HTTPException(408, "Request timed out")
            try:
                message = await asyncio.wait_for(receive(), remaining)
            except asyncio.TimeoutError:
                raise HTTPException(408, "Request timed out") from None
            if message["type"] == "http.request":
                size += len(message.get("body", b""))
                if size > limit:
                    raise HTTPException(404, "Unable to connect")

            return message

        await self.app(scope, read_body, send)
