# ./server/core/request_limits.py

import threading
import time
import asyncio
from collections import OrderedDict, deque
from contextlib import contextmanager

from fastapi import HTTPException
from starlette.responses import JSONResponse

BODY_LIMIT = 64 * 1024 * 1024
LOGIN_BODY_LIMIT = 8192



class LoginLimits:
    def __init__(self, per_client=30, total=120, window=60, workers=4):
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


    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)

            return

        limit = LOGIN_BODY_LIMIT if scope["path"] == "/session" else BODY_LIMIT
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

        if scope["method"] in ("POST", "PUT", "PATCH", "DELETE") and not (scope["path"] == "/session" and scope["method"] == "POST"):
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

        async def read_body():
            nonlocal size
            message = await receive()
            if message["type"] == "http.request":
                size += len(message.get("body", b""))
                if size > limit:
                    raise HTTPException(404, "Unable to connect")

            return message

        await self.app(scope, read_body, send)
