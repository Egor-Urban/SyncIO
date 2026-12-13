# ./server/api/sync.py

import asyncio
import json
import threading
from pathlib import Path
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field, model_validator

from server.api.auth import require_slot
from server.core.auth import get_slot
from server.core.audit import client_context, describe_client, record_event
from server.core.events import subscribe
from server.core.history import snapshot, existing_chunks
from server.core.storage import put_chunk, read_chunk, changes, get_settings, put_batch, put_object, read_object, save_settings

router = APIRouter()
socket_lock = threading.Lock()
socket_peers = {}



@asynccontextmanager
async def socket_limit(peer):
    with socket_lock:
        allowed = sum(socket_peers.values()) < 64 and socket_peers.get(peer, 0) < 16
        if allowed:
            socket_peers[peer] = socket_peers.get(peer, 0) + 1
    try:
        yield allowed
    finally:
        if allowed:
            with socket_lock:
                socket_peers[peer] -= 1
                if not socket_peers[peer]:
                    del socket_peers[peer]


class SettingsRequest(BaseModel):
    epoch: int = Field(default=0, ge=0)
    revision: int = Field(ge=0)
    data: dict


class ObjectRequest(BaseModel):
    v: Literal[1, 2] = 1
    epoch: int = Field(default=0, ge=0)
    path: str = Field(min_length=1, max_length=2048)
    revision: str
    base: str | None = None
    mode: Literal["snapshot", "patch", "delete"]
    header: str = Field(max_length=65536)
    body: str = Field(max_length=8 * 1024 * 1024)
    chunks: list[str] | None = Field(default=None, max_length=8192)


    @model_validator(mode="after")
    def check_chunks(self):
        import re

        if self.v == 2 and self.chunks is None or self.v == 1 and self.chunks is not None:
            raise ValueError("Invalid block list")
        if self.chunks is not None and not all(re.fullmatch(r"[a-f0-9]{64}", value) for value in self.chunks):
            raise ValueError("Invalid block list")

        return self



def object_data(body):
    data = body.model_dump()
    if body.v == 1:
        del data["chunks"]
    if data["epoch"] == 0:
        del data["epoch"]

    return data



@router.get("/settings")
def read_settings(slot=Depends(require_slot)):
    return get_settings(slot["secret_hash"])


@router.put("/settings")
def write_settings(body: SettingsRequest, slot=Depends(require_slot)):
    if slot["vault_name"] is None:
        raise HTTPException(409, "Set up the vault first")

    return save_settings(slot["secret_hash"], body.revision, body.data, body.epoch)


@router.get("/changes")
def read_changes(after: int = 0, slot=Depends(require_slot)):
    return changes(slot["secret_hash"], after)


@router.get("/objects/{revision}")
def download_object(revision: str, slot=Depends(require_slot)):
    return read_object(slot["secret_hash"], revision)


@router.post("/objects")
def upload_object(body: ObjectRequest, slot=Depends(require_slot)):
    if slot["vault_name"] is None:
        raise HTTPException(409, "Set up the vault first")

    return put_object(slot["secret_hash"], slot["vault_name"], object_data(body))


@router.websocket("/events")
async def events(websocket: WebSocket):
    peer = websocket.client.host if websocket.client else "unknown"
    async with socket_limit(peer) as allowed:
        if not allowed:
            await websocket.close(code=1008)

            return

        await stream_events(websocket)



async def stream_events(websocket):
    await websocket.accept()
    slot = None
    try:
        token = await asyncio.wait_for(websocket.receive_text(), 10)
        if len(token) > 4096:
            await websocket.close(code=1008)

            return

        cursor = 0
        if token.startswith("{"):
            message = json.loads(token)
            token = message.get("token")
            cursor = message.get("after", 0)
            headers = {"x-syncio-client": message.get("client_id", ""), "x-syncio-platform": message.get("platform", "unknown")}
            peer = websocket.client.host if websocket.client else "unknown"
            client_context.set(describe_client(headers, peer))
        if not isinstance(token, str) or not isinstance(cursor, int) or cursor < 0:
            await websocket.close(code=1008)

            return

        slot = await asyncio.to_thread(get_slot, token)
        if slot is None:
            await websocket.close(code=1008)

            return

        record_event(slot["secret_hash"], "Event stream authorized and connected")
        async with subscribe(slot["secret_hash"]) as event:
            receiver = asyncio.create_task(websocket.receive())
            try:
                while True:
                    event.clear()
                    current = await asyncio.to_thread(get_slot, token)
                    if current is None:
                        await websocket.close(code=1008)

                        return
                    if current["epoch"] != slot["epoch"]:
                        await websocket.send_json({"encryption_changed": True})
                        await websocket.close()

                        return

                    try:
                        rows = await asyncio.to_thread(changes, slot["secret_hash"], cursor)
                    except HTTPException as error:
                        if error.status_code != 409:
                            raise
                        await websocket.send_json({"snapshot": True})
                        cursor = (await asyncio.to_thread(snapshot, slot["secret_hash"]))["cursor"]
                        rows = []
                    if rows:
                        cursor = rows[-1]["cursor"]
                        await websocket.send_json({"cursor": cursor})
                        if len(rows) == 500:
                            continue
                    waiter = asyncio.create_task(event.wait())
                    try:
                        done, _ = await asyncio.wait([receiver, waiter], timeout=30, return_when=asyncio.FIRST_COMPLETED)
                        if receiver in done:
                            return
                    finally:
                        waiter.cancel()
                        await asyncio.gather(waiter, return_exceptions=True)
            finally:
                receiver.cancel()
                await asyncio.gather(receiver, return_exceptions=True)
    except WebSocketDisconnect:
        return
    except (asyncio.TimeoutError, ValueError, AttributeError, HTTPException):
        try:
            await websocket.close(code=1008)
        except (WebSocketDisconnect, RuntimeError):
            pass
    finally:
        if slot is not None:
            record_event(slot["secret_hash"], "Event stream disconnected")



@router.get("/release")
def get_release(slot=Depends(require_slot)):
    path = Path(__file__).resolve().parents[1] / "data" / "releases" / "latest.json"
    if not path.is_file():
        raise HTTPException(404, "Unable to connect")

    return json.loads(path.read_text(encoding="utf-8"))



@router.post("/batch")
def upload_batch(body: list[ObjectRequest], slot=Depends(require_slot)):
    if slot["vault_name"] is None or not 1 <= len(body) <= 10:
        raise HTTPException(400, "Invalid batch")

    return put_batch(slot["secret_hash"], slot["vault_name"], [object_data(item) for item in body])



class ChunkRequest(BaseModel):
    epoch: int = Field(default=0, ge=0)
    data: str = Field(max_length=4 * 1024 * 1024)



@router.put("/chunks/{chunk_id}")
def upload_chunk(chunk_id: str, body: ChunkRequest, slot=Depends(require_slot)):
    return put_chunk(slot["secret_hash"], chunk_id, body.data, body.epoch)


@router.get("/chunks/{chunk_id}")
def download_chunk(chunk_id: str, slot=Depends(require_slot)):
    return read_chunk(slot["secret_hash"], chunk_id)



class BlocksRequest(BaseModel):
    epoch: int = Field(default=0, ge=0)
    ids: list[str] = Field(max_length=512)



@router.post("/chunks/check")
def check_chunks(body: BlocksRequest, slot=Depends(require_slot)):
    return existing_chunks(slot["secret_hash"], body.ids, body.epoch)



@router.get("/snapshot")
def read_snapshot(after: str = "", slot=Depends(require_slot)):
    return snapshot(slot["secret_hash"], after)



class RevisionsRequest(BaseModel):
    revisions: list[str] = Field(min_length=1, max_length=64)



@router.post("/objects/read")
def read_revisions(body: RevisionsRequest, slot=Depends(require_slot)):
    from server.core.storage import open_store

    result = []
    size = 0
    with open_store() as connection:
        for revision in body.revisions:
            row = connection.execute("SELECT data FROM objects WHERE slot = ? AND revision = ?", (slot["secret_hash"], revision)).fetchone()
            if row is None:
                raise HTTPException(404, "Unable to connect")
            if result and size + len(row["data"]) > 8 * 1024 * 1024:
                break
            result.append(json.loads(row["data"]))
            size += len(row["data"])

    return result
