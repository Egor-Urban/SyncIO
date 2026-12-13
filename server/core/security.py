# ./server/core/security.py

import ipaddress
import logging
import time
from contextlib import suppress
from contextvars import ContextVar
from pathlib import Path

from fastapi import FastAPI, HTTPException
from starlette.responses import JSONResponse

from server.config import load_config

log = logging.getLogger(__name__)
request_session = ContextVar("syncio_session", default=None)
LOCAL_NETWORKS = tuple(ipaddress.ip_network(value) for value in ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7"))



def local_address(value):
    try:
        address = ipaddress.ip_address(value)
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
    except ValueError:
        return False

    return any(address.version == network.version and address in network for network in LOCAL_NETWORKS)



def secure_request(scope):
    if scope.get("scheme") in ("https", "wss"):
        return True

    peer = scope.get("client")
    if not peer:
        return False
    try:
        address = ipaddress.ip_address(peer[0])
    except ValueError:
        return False
    headers = dict(scope.get("headers", []))
    for value in load_config().get("trusted_proxies", []):
        network = ipaddress.ip_network(value, strict=False)
        if address.version == network.version and address in network and headers.get(b"x-forwarded-proto") == b"https":
            return True

    return False



def forwarded_peer(scope):
    peer = scope.get("client")
    if not peer:
        return None

    networks = [ipaddress.ip_network(value, strict=False) for value in load_config().get("trusted_proxies", [])]
    forwarded = dict(scope.get("headers", [])).get(b"x-forwarded-for", b"").decode("ascii", errors="ignore").split(",")
    if len(forwarded) > 16:
        return peer

    current = peer[0]
    for value in reversed(forwarded):
        try:
            address = ipaddress.ip_address(current)
            trusted = any(address.version == network.version and address in network for network in networks)
            if not trusted:
                break
            current = str(ipaddress.ip_address(value.strip()))
        except ValueError:
            return peer

    return (current, peer[1])



def check_session(connection, slot):
    token_hash = request_session.get()
    if token_hash is None:
        return

    row = connection.execute("SELECT 1 FROM sessions WHERE token_hash = ? AND secret_hash = ? AND expires > ?", (token_hash, slot, int(time.time()))).fetchone()
    if row is None:
        raise HTTPException(404, "Unable to connect")



def private_directory(path):
    path = Path(path)
    if path.is_symlink():
        raise ValueError("Data directory must not be a link")
    path.mkdir(parents=True, exist_ok=True, mode=0o700)
    path.chmod(0o700)



def checked_path(root, path):
    root = Path(root)
    target = Path(path)
    if root.is_symlink() or not target.is_relative_to(root):
        raise HTTPException(400, "Invalid storage path")
    current = root
    for part in target.relative_to(root).parts:
        if part == ".." or part.rstrip(" .") != part:
            raise HTTPException(400, "Invalid storage path")
        current = current / part
        if current.is_symlink():
            raise HTTPException(400, "Invalid storage path")

    return target



class SecureTransport:
    def __init__(self, app):
        self.app = app


    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            await self.app(scope, receive, send)

            return

        from server.core.auth import hash_secret

        for name in (b"authorization", b"content-length", b"x-forwarded-proto", b"x-forwarded-for"):
            if sum(key.lower() == name for key, value in scope.get("headers", [])) > 1:
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    response = JSONResponse({"detail": "Unable to connect"}, status_code=404, headers={"Cache-Control": "no-store"})
                    await response(scope, receive, send)

                return

        headers = dict(scope.get("headers", []))
        scheme, _, token = headers.get(b"authorization", b"").partition(b" ")
        token_hash = ""
        if scheme.lower() == b"bearer" and 1 <= len(token) <= 128:
            try:
                token_hash = hash_secret(token.decode("ascii"))
            except UnicodeDecodeError:
                pass
        context = request_session.set(token_hash)
        secured = secure_request(scope)
        peer = scope.get("client")
        allowed_local = load_config().get("allow_local_http", True) and peer and local_address(peer[0])

        async def send_private(message):
            if message["type"] == "http.response.start":
                extra = [(b"cache-control", b"no-store"), (b"pragma", b"no-cache"), (b"x-content-type-options", b"nosniff"), (b"referrer-policy", b"no-referrer")]
                if secured:
                    extra.append((b"strict-transport-security", b"max-age=31536000"))
                message["headers"] = list(message.get("headers", [])) + extra
            await send(message)

        try:
            if not secured and not allowed_local:
                if scope["type"] == "websocket":
                    await send({"type": "websocket.close", "code": 1008})
                else:
                    response = JSONResponse({"detail": "Unable to connect"}, status_code=404)
                    await response(scope, receive, send_private)

                return

            if secured:
                scope = dict(scope)
                scope["client"] = forwarded_peer(scope)
                scope["scheme"] = "wss" if scope["type"] == "websocket" else "https"
            await self.app(scope, receive, send_private)
        finally:
            request_session.reset(context)



class PrivateAPI(FastAPI):
    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            await super().__call__(scope, receive, send)

            return

        started = False

        async def send_private(message):
            nonlocal started
            if message["type"] in ("http.response.start", "websocket.accept", "websocket.close"):
                started = True
            await send(message)

        try:
            await super().__call__(scope, receive, send_private)
        except Exception as error:
            log.error("Request failed (%s)", type(error).__name__)
            if not started and scope["type"] == "http":
                response = JSONResponse({"detail": "Unable to connect"}, status_code=500, headers={"Cache-Control": "no-store"})
                await response(scope, receive, send)
            elif scope["type"] == "websocket":
                with suppress(Exception):
                    await send({"type": "websocket.close", "code": 1011})
