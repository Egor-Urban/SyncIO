# ./server/main.py

# Version: 1.0.4
# Project: SyncIO
# Developer: Egor Urban

import sys
import uvicorn
from pathlib import Path
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.api.auth import router as auth_router
from server.api.sync import router as sync_router
from server.api.transfers import router as transfers_router
from server.config import load_config
from server.core.console import run_console
from server.core.audit import AuditContext
from server.core.logging import lifespan
from server.core.request_limits import RequestLimits
from server.core.security import PrivateAPI, SecureTransport

app = PrivateAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan, version="1.0.4")
app.add_middleware(RequestLimits)
app.add_middleware(AuditContext)
app.add_middleware(SecureTransport)
app.router.redirect_slashes = False
app.include_router(auth_router)
app.include_router(sync_router)
app.include_router(transfers_router)



@app.exception_handler(RequestValidationError)
async def invalid_request(request, error):
    return JSONResponse(status_code=404, content={"detail": "Unable to connect"})


@app.exception_handler(404)
@app.exception_handler(405)
async def missing_resource(request, error):
    return JSONResponse(status_code=404, content={"detail": "Unable to connect"})


@app.exception_handler(Exception)
async def private_error(request, error):
    return JSONResponse(status_code=500, content={"detail": "Unable to connect"}, headers={"Cache-Control": "no-store"})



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
        "timeout_graceful_shutdown": 10,
        "proxy_headers": False,
        "limit_concurrency": settings.get("max_connections", 128),
        "backlog": 128,
        "timeout_keep_alive": 5,
        "h11_max_incomplete_event_size": 16384,
    }
    try:
        if sys.stdin.isatty() and sys.stdout.isatty():
            run_console(app, options)
        else:
            uvicorn.run(app, **options)
    except (OSError, RuntimeError) as error:
        print(f"Server stopped: {error}", file=sys.stderr)

        return 1

    return 0

if __name__ == "__main__":
    raise SystemExit(main())
