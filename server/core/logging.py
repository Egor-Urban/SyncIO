# ./server/core/logging.py

import logging
import asyncio
import threading
from contextlib import ExitStack, asynccontextmanager

from server.vendor.logger import setup_logging
from server.core.events import listen_postgres
from server.config import LOG_DIRECTORY
from server.core.security import private_directory

log = logging.getLogger(__name__)



async def maintenance(stop):
    from server.core.history import maintain_history

    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), 3600)
        except asyncio.TimeoutError:
            try:
                await asyncio.to_thread(maintain_history)
            except Exception as error:
                log.error("History cleanup failed (%s)", type(error).__name__)



@asynccontextmanager
async def lifespan(app):
    with ExitStack() as exit_stack:
        private_directory(LOG_DIRECTORY)
        setup_logging(exit_stack=exit_stack)
        for path in LOG_DIRECTORY.glob("*.log"):
            if not path.is_symlink():
                path.chmod(0o600)
        log.info("Server started")
        stop = threading.Event()
        listener = threading.Thread(target=listen_postgres, args=(stop,), daemon=True)
        listener.start()
        maintenance_stop = asyncio.Event()
        task = asyncio.create_task(maintenance(maintenance_stop))
        try:
            yield
        finally:
            maintenance_stop.set()
            await task
            stop.set()
            await asyncio.to_thread(listener.join, 2)
