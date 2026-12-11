# ./server/api/sync.py

import asyncio
import json
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from pydantic import BaseModel, Field

from server.api.auth import require_slot
from server.core.auth import get_slot
from server.core.storage import put_chunk, read_chunk, changes, get_settings, put_batch, put_object, read_object, save_settings

router = APIRouter()



class SettingsRequest(BaseModel):
    epoch: int = Field(default=0, ge=0)
    revision: int = Field(ge=0)
    data: dict


class ObjectRequest(BaseModel):
    v: Literal[1] = 1
    epoch: int = Field(default=0, ge=0)
    path: str = Field(min_length=1, max_length=2048)
    revision: str
    base: str | None = None
    mode: Literal["snapshot", "patch", "delete"]
    header: str = Field(max_length=1024 * 1024)
    body: str = Field(max_length=32 * 1024 * 1024)



def object_data(body):
    data = body.model_dump()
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
    await websocket.accept()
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
        if not isinstance(token, str) or not isinstance(cursor, int) or cursor < 0:
            await websocket.close(code=1008)

            return

        slot = await asyncio.to_thread(get_slot, token)
        if slot is None:
            await websocket.close(code=1008)

            return

        while True:
            current = await asyncio.to_thread(get_slot, token)
            if current is None:
                await websocket.close(code=1008)

                return
            if current["epoch"] != slot["epoch"]:
                await websocket.send_json({"encryption_changed": True})
                await websocket.close()

                return

            rows = await asyncio.to_thread(changes, slot["secret_hash"], cursor)
            if rows:
                cursor = rows[-1]["cursor"]
                await websocket.send_json({"cursor": cursor})
            try:
                message = await asyncio.wait_for(websocket.receive(), 1)
                if message["type"] == "websocket.disconnect":
                    return
            except asyncio.TimeoutError:
                pass
    except WebSocketDisconnect:
        return
    except (asyncio.TimeoutError, ValueError, AttributeError, HTTPException):
        try:
            await websocket.close(code=1008)
        except (WebSocketDisconnect, RuntimeError):
            pass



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
