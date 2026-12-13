# ./server/config.py

import json
import ipaddress
from pathlib import Path

LOG_DIRECTORY = Path(__file__).resolve().parent / "logs"
CONFIG_PATH = Path(__file__).resolve().parent / "config.json"



def load_config():
    settings = {"host": "0.0.0.0", "port": 8000}
    if CONFIG_PATH.is_file():
        settings.update(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))
    if not isinstance(settings["host"], str) or not settings["host"] or len(settings["host"]) > 255 or any(ord(char) < 32 for char in settings["host"]):
        raise ValueError("Invalid server host")

    for name, minimum, maximum, default in [("port", 1, 65535, 8000), ("max_connections", 16, 1024, 128), ("slot_quota_bytes", 1024 * 1024, 1024 ** 5, 10 * 1024 ** 3), ("slot_object_limit", 1000, 1000000, 100000)]:
        value = settings.get(name, default)
        if isinstance(value, bool) or not isinstance(value, int) or not minimum <= value <= maximum:
            raise ValueError("Invalid server limit: " + name)
    proxies = settings.get("trusted_proxies", [])
    if not isinstance(proxies, list) or len(proxies) > 32:
        raise ValueError("Invalid trusted proxies")
    for proxy in proxies:
        try:
            network = ipaddress.ip_network(proxy, strict=False)
        except ValueError:
            raise ValueError("Invalid trusted proxy") from None
        if network.prefixlen == 0:
            raise ValueError("Trusted proxy must use a specific network")
    if not isinstance(settings.get("allow_local_http", True), bool):
        raise ValueError("Invalid local HTTP setting")

    return settings
