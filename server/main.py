# ./server/main.py

# Version: 0.1.0
# Project: SyncIO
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
from server.config import load_config
from server.core.logging import lifespan

app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
app.include_router(auth_router)



@app.exception_handler(RequestValidationError)
async def invalid_request(request, error):
    return JSONResponse(status_code=404, content={"detail": "Unable to connect"})


@app.exception_handler(404)
async def missing_resource(request, error):
    return JSONResponse(status_code=404, content={"detail": "Unable to connect"})



def main():
    settings = load_config()
    uvicorn.run(app, host=settings["host"], port=settings["port"], server_header=False, access_log=False)

if __name__ == "__main__":
    main()
