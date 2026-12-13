# ./server/core/events.py

import asyncio
import logging
import threading
from contextlib import asynccontextmanager

from server.config import load_config

listeners = {}
lock = threading.Lock()
log = logging.getLogger(__name__)



def publish(slot):
    with lock:
        targets = list(listeners.get(slot, ()))
    for loop, event in targets:
        if not loop.is_closed():
            try:
                loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass



@asynccontextmanager
async def subscribe(slot):
    target = (asyncio.get_running_loop(), asyncio.Event())
    with lock:
        listeners.setdefault(slot, set()).add(target)
    try:
        yield target[1]
    finally:
        with lock:
            listeners[slot].discard(target)
            if not listeners[slot]:
                del listeners[slot]



def listen_postgres(stop):
    url = load_config().get("database_url")
    if not url:
        return

    import psycopg

    while not stop.is_set():
        try:
            with psycopg.connect(url, autocommit=True) as connection:
                connection.execute("LISTEN syncio_changes")
                while not stop.is_set():
                    for message in connection.notifies(timeout=1):
                        publish(message.payload)
                        if stop.is_set():
                            break
        except Exception as error:
            log.error("Change listener lost its connection (%s)", type(error).__name__)
            stop.wait(5)
