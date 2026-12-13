# ./server/api/transfers.py

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field

from server.api.auth import require_slot
from server.core.request_limits import LoginLimits
from server.core.transfers import create_transfer, redeem_transfer

router = APIRouter()
limits = LoginLimits(per_client=20, total=120, workers=4)



class TransferRequest(BaseModel):
    id: str = Field(pattern=r"^[a-f0-9]{64}$")
    code_hash: str = Field(pattern=r"^[a-f0-9]{64}$")
    share: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")
    expires: int = Field(gt=0)


class RedeemRequest(BaseModel):
    id: str = Field(pattern=r"^[a-f0-9]{64}$")
    proof: str = Field(pattern=r"^[a-f0-9]{64}$")



@router.post("/transfers")
def upload_transfer(body: TransferRequest, slot=Depends(require_slot)):
    return create_transfer(slot["secret_hash"], body.id, body.code_hash, body.share, body.expires)


@router.post("/transfers/redeem")
def download_transfer(body: RedeemRequest, request: Request):
    peer = request.client.host if request.client else "unknown"
    with limits.attempt(peer) as allowed:
        if not allowed:
            raise HTTPException(404, "Unable to connect")

        return redeem_transfer(body.id, body.proof)
