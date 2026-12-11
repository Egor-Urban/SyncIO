# ./server/vendor/logger.py

# PyLogger 2.7.16 r by Urban Egor
# Source: https://github.com/Egor-Urban/PyLogger/blob/main/logger.py
# SPDX-License-Identifier: MIT
#
# Copyright (c) Urban Egor
#
# Permission is hereby granted, free of charge, to any person obtaining a copy
# of this software and associated documentation files (the "Software"), to deal
# in the Software without restriction, including without limitation the rights
# to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
# copies of the Software, and to permit persons to whom the Software is
# furnished to do so, subject to the following conditions:
#
# The above copyright notice and this permission notice shall be included in all
# copies or substantial portions of the Software.
#
# THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
# IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
# FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
# AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
# LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
# OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
# SOFTWARE.


import logging
import os
import sys
import time
import shutil
import atexit
import signal
from logging.handlers import TimedRotatingFileHandler, QueueHandler, QueueListener
from queue import Queue
from functools import lru_cache
from typing import Optional

from server import config



@lru_cache(maxsize=256)
def get_cached_relpath(pathname: str) -> str:
    try:
        return os.path.relpath(pathname)

    except (ValueError, Exception):
        return pathname



class CachedRelativePathFormatter(logging.Formatter):
    def format(self, record):
        if not hasattr(record, 'relpath'):
            record.relpath = get_cached_relpath(record.pathname)

        return super().format(record)



class ColorFormatter(CachedRelativePathFormatter):
    def __init__(self, fmt, datefmt=None):
        super().__init__(fmt, datefmt)
        self.use_colors = sys.stdout.isatty() or os.getenv("FORCE_COLOR") == "1"

    LEVEL_COLORS = {
        logging.DEBUG: "\x1b[38;20m",    # Grey
        logging.INFO: "\x1b[34;20m",     # Blue
        logging.WARNING: "\x1b[33;20m",  # Yellow
        logging.ERROR: "\x1b[31;20m",    # Red
        logging.CRITICAL: "\x1b[31;1m",  # Bold Red
    }

    CYAN = "\x1b[36m"
    RESET = "\x1b[0m"


    def format(self, record):
        if not hasattr(record, 'relpath'):
            record.relpath = get_cached_relpath(record.pathname)

        if not self.use_colors:
            return super().format(record)

        orig_levelname = record.levelname
        orig_relpath = record.relpath

        color = self.LEVEL_COLORS.get(record.levelno, self.RESET)
        record.levelname = f"{color}{orig_levelname}{self.RESET}"
        record.relpath = f"{self.CYAN}{orig_relpath}{self.RESET}"

        try:
            return super().format(record)

        finally:
            record.levelname = orig_levelname
            record.relpath = orig_relpath



class LinuxSafeRotatingHandler(TimedRotatingFileHandler):
    def handleError(self, record):
        sys.stderr.write(f"--- LOGGER CRITICAL ERROR: {record} ---\n")
        super().handleError(record)


    def doRollover(self):
        if self.stream:
            self.stream.close()
            self.stream = None

        dfn = os.path.join(
            os.path.dirname(self.baseFilename),
            time.strftime(getattr(config, 'LOG_FILENAME_FORMAT', '%Y-%m-%d_%H-%M-%S.log'))
        )

        if os.path.exists(self.baseFilename):
            try:
                if os.path.exists(dfn):
                    with open(self.baseFilename, 'rb') as f_in, open(dfn, 'ab') as f_out:
                        shutil.copyfileobj(f_in, f_out)
                    os.remove(self.baseFilename)

                else:
                    os.rename(self.baseFilename, dfn)

            except (OSError, IOError):
                self.handleError(None)

        if not self.delay:
            self.stream = self._open()



def setup_logging(*, exit_stack=None) -> Optional[QueueListener]:
    root_logger = logging.getLogger()
    if root_logger.hasHandlers():
        return None

    log_dir = getattr(config, 'LOG_DIRECTORY', 'logs')
    os.makedirs(log_dir, mode=0o755, exist_ok=True)

    log_queue = Queue(getattr(config, 'LOG_QUEUE_SIZE', 10000))

    log_format = getattr(config, 'LOG_FORMAT', '[%(asctime)s] %(levelname)-8s [%(relpath)s:%(lineno)d] %(message)s')
    date_format = getattr(config, 'LOG_DATETIME_FORMAT', '%Y-%m-%d %H:%M:%S')

    console_h = logging.StreamHandler(sys.stdout)
    console_h.setFormatter(ColorFormatter(log_format, datefmt=date_format))

    file_path = os.path.join(log_dir, getattr(config, 'LOG_CURRENT_NAME', 'current.log'))
    file_h = LinuxSafeRotatingHandler(
        filename=file_path,
        when=getattr(config, 'LOG_ROTATION_TIME', 'midnight'),
        backupCount=getattr(config, 'LOG_BACKUP_COUNT', 7),
        encoding=getattr(config, 'ENCODING', 'utf-8')
    )

    file_h.setFormatter(CachedRelativePathFormatter(log_format, datefmt=date_format))

    listener = QueueListener(log_queue, console_h, file_h, respect_handler_level=True)
    listener.start()

    queue_handler = QueueHandler(log_queue)
    previous_level = root_logger.level
    root_logger.setLevel(getattr(config, "LOG_LEVEL", logging.INFO))
    root_logger.addHandler(queue_handler)

    def stop_all(*args):
        if queue_handler in root_logger.handlers:
            root_logger.removeHandler(queue_handler)
            root_logger.setLevel(previous_level)
            listener.stop()
            console_h.close()
            file_h.close()

        if args and isinstance(args[0], int):
            sys.exit(0)

    if exit_stack is None:
        atexit.register(stop_all)
        signal.signal(signal.SIGTERM, stop_all)
        signal.signal(signal.SIGINT, stop_all)
    else:
        exit_stack.callback(stop_all)

    return listener
