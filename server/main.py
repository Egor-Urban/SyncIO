# ./server/main.py

# Version: 0.2.0
# Project: SyncIO
# License: MIT
# Developer: Egor Urban

import sys
import uvicorn
from pathlib import Path
from fastapi import FastAPI
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.api.auth import router as auth_router
from server.api.sync import router as sync_router
from server.config import load_config
from server.core.logging import lifespan
from server.core.request_limits import RequestLimits

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.add_middleware(RequestLimits)
app.include_router(auth_router)
app.include_router(sync_router)



@app.exception_handler(RequestValidationError)
async def invalid_request(request, error):
    return JSONResponse(status_code=404, content={"detail": "Unable to connect"})


@app.exception_handler(404)
async def missing_resource(request, error):
    return JSONResponse(status_code=404, content={"detail": "Unable to connect"})



def main():
    settings = load_config()
    cert_path = settings.get("ssl_certfile")
    key_path = settings.get("ssl_keyfile")
    if bool(cert_path) != bool(key_path):
        raise ValueError("Set both TLS certificate and key paths")

    options = {
        "host": settings["host"],
        "port": settings["port"],
        "server_header": False,
        "access_log": False,
        "ws_max_size": 4096,
        "ws_max_queue": 4,
        "ssl_certfile": cert_path,
        "ssl_keyfile": key_path,
    }
    uvicorn.run(app, **options)

if __name__ == "__main__":
    main()
