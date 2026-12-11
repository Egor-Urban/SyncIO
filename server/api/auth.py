# ./server/api/auth.py

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from server.core.auth import get_slot, initialize_slot, login, logout

router = APIRouter()




def require_slot(request: Request):
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    slot = None
    if scheme.lower() == "bearer" and token:
        slot = get_slot(token)

    if slot is None:
        raise HTTPException(status_code=404, detail="Unable to connect")

    return slot



def slot_info(slot):
    return {
        "initialized": slot["vault_name"] is not None,
        "vault_name": slot["vault_name"],
        "encryption": bool(slot["encryption"]),
    }



class LoginRequest(BaseModel):
    secret: str = Field(min_length=1, max_length=512)
    password: str = Field(min_length=1, max_length=1024)



class InitRequest(BaseModel):
    vault_name: str = Field(min_length=1, max_length=255, pattern=r"^[^/\\\x00-\x1f]+$")
    encryption: bool = False




@router.post("/session")
def open_session(body: LoginRequest):
    session = login(body.secret, body.password)
    if session is None:
        raise HTTPException(status_code=404, detail="Unable to connect")

    return session



@router.get("/session")
def read_session(slot=Depends(require_slot)):
    return slot_info(slot)



@router.post("/initialize")
def initialize(body: InitRequest, slot=Depends(require_slot)):
    if body.vault_name in (".", "..") or not body.vault_name.strip():
        raise HTTPException(status_code=400, detail="Invalid vault name")

    updated_slot = initialize_slot(slot["secret_hash"], body.vault_name, body.encryption)

    return slot_info(updated_slot)



@router.delete("/session", status_code=204)
def close_session(request: Request, slot=Depends(require_slot)):
    token = request.headers["authorization"].partition(" ")[2]
    logout(token)
