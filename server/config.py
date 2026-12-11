# ./server/config.py

import json
from pathlib import Path

LOG_DIRECTORY = Path(__file__).resolve().parent / "logs"
CONFIG_PATH = Path(__file__).resolve().parent / "config.json"



def load_config():
    settings = {"host": "127.0.0.1", "port": 8000}
    if CONFIG_PATH.is_file():
        settings.update(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))

    return settings
