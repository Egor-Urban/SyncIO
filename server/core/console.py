# ./server/core/console.py

import asyncio
import signal
import uvicorn
from contextlib import suppress
from prompt_toolkit.patch_stdout import patch_stdout

from server.core.manager import ServerManager



def run_server(server):
    try:
        server.run()
    except SystemExit as error:
        if error.code not in (None, 0):
            raise RuntimeError("Unable to start server") from error



async def serve_console(app, options):
    server = uvicorn.Server(uvicorn.Config(app, **options))
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    previous_signals = {}
    menu = None
    worker = None
    stop_task = None

    def stop_server(number, frame):
        loop.call_soon_threadsafe(stop.set)

    try:
        for number in (signal.SIGINT, signal.SIGTERM):
            previous_signals[number] = signal.signal(number, stop_server)
        worker = asyncio.create_task(asyncio.to_thread(run_server, server))
        stop_task = asyncio.create_task(stop.wait())
        while not server.started and not worker.done() and not stop.is_set():
            await asyncio.sleep(0.05)
        if server.started and not worker.done() and not stop.is_set():
            print("\nSyncIO server is ready. Logs and menu use this terminal.")
            menu = asyncio.create_task(ServerManager().run())
            await asyncio.wait((worker, stop_task, menu), return_when=asyncio.FIRST_COMPLETED)
    finally:
        server.should_exit = True
        if menu is not None:
            menu.cancel()
            with suppress(asyncio.CancelledError):
                await menu
        if stop_task is not None:
            stop_task.cancel()
            with suppress(asyncio.CancelledError):
                await stop_task
        try:
            if worker is not None:
                await worker
        finally:
            for number, handler in previous_signals.items():
                signal.signal(number, handler)



def run_console(app, options):
    with patch_stdout(raw=True):
        asyncio.run(serve_console(app, options))
