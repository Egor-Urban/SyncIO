# ./server/api/auth.py

import base64
import json
import logging

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

from server.core.auth import get_slot, initialize_slot, login, logout
from server.core.request_limits import LoginLimits
from server.core.audit import client_context, record_event

router = APIRouter()
login_limits = LoginLimits()
log = logging.getLogger(__name__)



def require_slot(request: Request):
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    slot = None
    if scheme.lower() == "bearer" and token:
        slot = get_slot(token)

    if slot is None:
        raise HTTPException(status_code=404, detail="Unable to connect")
    if request.method in ("POST", "PUT", "PATCH", "DELETE") and slot["data_context"] and request.headers.get("x-syncio-data-context") != "1":
        raise HTTPException(status_code=404, detail="Unable to connect")

    return slot



def slot_info(slot):
    return {
        "protocol": 2,
        "epoch": slot["epoch"],
        "initialized": slot["vault_name"] is not None,
        "vault_name": slot["vault_name"],
        "encryption": bool(slot["encryption"]),
        "crypto": json.loads(slot["crypto"]) if slot["crypto"] else None,
        "data_context": slot["data_context"],
    }



class LoginRequest(BaseModel):
    secret: str = Field(min_length=1, max_length=512)
    password: str = Field(min_length=1, max_length=1024)



class CryptoData(BaseModel):
    salt: str = Field(max_length=64)
    check: str = Field(max_length=1024)


    @field_validator("salt", "check")
    @classmethod
    def check_bytes(cls, value, info):
        data = base64.b64decode(value, validate=True)
        if info.field_name == "salt" and len(data) != 16:
            raise ValueError("Invalid key salt")
        if info.field_name == "check" and len(data) < 28:
            raise ValueError("Invalid key check")

        return value


class InitRequest(BaseModel):
    vault_name: str = Field(min_length=1, max_length=255, pattern=r"^[^/\\\x00-\x1f]+$")
    encryption: bool = False
    crypto: CryptoData | None = None
    settings: dict | None = None



class EncryptionRequest(BaseModel):
    settings_revision: int = Field(ge=0)
    epoch: int = Field(ge=0)
    crypto: CryptoData
    settings: dict



@router.post("/session")
def open_session(body: LoginRequest, request: Request):
    client = request.client.host if request.client else "unknown"
    with login_limits.attempt(client) as allowed:
        if not allowed:
            raise HTTPException(status_code=404, detail="Unable to connect")

        session = login(body.secret, body.password)
    if session is None:
        log.warning("%s | Login failed", client_context.get())
        raise HTTPException(status_code=404, detail="Unable to connect")

    return session



@router.get("/session")
def read_session(slot=Depends(require_slot)):
    return slot_info(slot)



@router.post("/initialize")
def initialize(body: InitRequest, slot=Depends(require_slot)):
    if body.vault_name in (".", "..") or not body.vault_name.strip():
        raise HTTPException(status_code=400, detail="Invalid vault name")

    if body.encryption and not body.crypto:
        raise HTTPException(400, detail="Key data is missing")

    crypto = body.crypto.model_dump() if body.crypto else None
    updated_slot = initialize_slot(slot["secret_hash"], body.vault_name, body.encryption, crypto, body.settings)
    record_event(slot["secret_hash"], "Vault setup accepted")

    return slot_info(updated_slot)



@router.delete("/session", status_code=204)
def close_session(request: Request, slot=Depends(require_slot)):
    token = request.headers["authorization"].partition(" ")[2]
    logout(token)
    record_event(slot["secret_hash"], "Logged out; session closed")



@router.post("/encryption")
def turn_on_encryption(body: EncryptionRequest, slot=Depends(require_slot)):
    from server.core.storage import enable_encryption

    updated = enable_encryption(slot["secret_hash"], body.epoch, body.crypto.model_dump(), body.settings, body.settings_revision)

    return slot_info(updated)
