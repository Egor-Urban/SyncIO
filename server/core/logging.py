# ./server/core/logging.py

import logging
from contextlib import ExitStack, asynccontextmanager

from server.vendor.logger import setup_logging

log = logging.getLogger(__name__)



@asynccontextmanager
async def lifespan(app):
    with ExitStack() as exit_stack:
        setup_logging(exit_stack=exit_stack)
        log.info("Server started")
        yield
