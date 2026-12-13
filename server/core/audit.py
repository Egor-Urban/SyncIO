# ./server/core/audit.py

import logging
import re
from contextvars import ContextVar

log = logging.getLogger(__name__)
client_context = ContextVar("syncio_client", default="Server manager")



def describe_client(headers, peer):
    client = headers.get("x-syncio-client", "")
    platform = headers.get("x-syncio-platform", "unknown")
    if not isinstance(client, str) or not re.fullmatch(r"[a-f0-9-]{36}", client):
        client = "legacy"
    else:
        client = client[:8]
    if not isinstance(platform, str) or not re.fullmatch(r"[a-z0-9_-]{1,24}", platform):
        platform = "unknown"
    peer = re.sub(r"[^a-zA-Z0-9.:_-]", "?", peer)[:64]

    return f"Client {client} ({platform}, {peer})"



def record_event(slot, message):
    log.info("%s | Slot %s | %s", client_context.get(), slot[:12], message)



def record_files(slot, actions):
    if not actions:
        return

    created = actions.count("created")
    updated = actions.count("updated")
    deleted = actions.count("deleted")
    record_event(slot, f"File entries: created={created}, updated={updated}, deleted={deleted}")



class AuditContext:
    def __init__(self, app):
        self.app = app


    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)

            return

        headers = {}
        for name, value in scope["headers"]:
            headers[name.decode("latin1").lower()] = value.decode("latin1")
        peer = scope.get("client")
        client = describe_client(headers, peer[0] if peer else "unknown")
        token = client_context.set(client)
        try:
            await self.app(scope, receive, send)
        finally:
            client_context.reset(token)
