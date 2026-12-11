# ./server/main.py

# Version: 0.1.0
# Project: SyncIO
# Developer: Egor Urban

import uvicorn
from fastapi import FastAPI

from server.api.health import router as health_router
from server.core.logging import lifespan

app = FastAPI(title="SyncIO", version="0.1.0", lifespan=lifespan)
app.include_router(health_router)



def main():
    uvicorn.run(app, host="127.0.0.1", port=8000)

if __name__ == "__main__":
    main()
