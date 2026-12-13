# ./build.py

# Version: 1.0.2
# Project: SyncIO
# Developer: Egor Urban

import json
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent
PLUGIN_DIR = PROJECT_DIR / "plugin"
SERVER_DIR = PROJECT_DIR / "server"
BUILD_DIR = PROJECT_DIR / "build"
LICENSE_FILES = ("LICENSE", "THIRD_PARTY_NOTICES")



def copy_server(ready):
    package = ready / "server"
    package.mkdir(parents=True)
    sources = [SERVER_DIR / name for name in ("main.py", "config.py", "migrate.py")]
    for name in ("api", "core", "vendor"):
        directory = SERVER_DIR / name
        if directory.is_symlink():
            raise ValueError("Server source directory must not be a link")
        sources.extend(sorted(directory.glob("*.py")))
    for source in sources:
        relative = source.relative_to(SERVER_DIR)
        current = SERVER_DIR
        for part in relative.parts:
            current = current / part
            if current.is_symlink():
                raise ValueError("Server source must not be a link")
        target = package / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
    shutil.copy2(SERVER_DIR / "requirements.txt", ready / "requirements.txt")
    for name in LICENSE_FILES:
        shutil.copy2(PROJECT_DIR / name, ready / name)


def publish_build(ready, target, previous):
    if target.exists():
        target.rename(previous)
    try:
        ready.rename(target)
    except OSError:
        if previous.exists():
            previous.rename(target)
        raise



def main():
    manifest = json.loads((PROJECT_DIR / "manifest.json").read_text(encoding="utf-8"))
    package = json.loads((PROJECT_DIR / "package.json").read_text(encoding="utf-8"))
    version = manifest.get("version", "")
    if not isinstance(version, str) or not re.fullmatch(r"\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?", version):
        raise ValueError("Invalid plugin version")
    if manifest.get("id") != "syncio" or package.get("version") != version:
        raise ValueError("Plugin ID and versions must match")

    npm_path = shutil.which("npm")
    if npm_path is None:
        raise RuntimeError("Node.js and npm are required")
    if BUILD_DIR.is_symlink():
        raise ValueError("Build directory must not be a link")
    target = BUILD_DIR / ("syncio-" + version)
    server_target = BUILD_DIR / ("server-" + version)
    if target.is_symlink() or server_target.is_symlink():
        raise ValueError("Build target must not be a link")

    subprocess.run([npm_path, "run", "build"], cwd=PROJECT_DIR, check=True)
    BUILD_DIR.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".syncio-", dir=BUILD_DIR) as temporary:
        ready = Path(temporary) / target.name
        ready.mkdir()
        for name in ("main.js", "manifest.json", *LICENSE_FILES):
            shutil.copy2(PROJECT_DIR / name, ready / name)
        shutil.copy2(PLUGIN_DIR / "styles.css", ready / "styles.css")
        server_ready = Path(temporary) / server_target.name
        copy_server(server_ready)
        publish_build(ready, target, Path(temporary) / "previous-plugin")
        publish_build(server_ready, server_target, Path(temporary) / "previous-server")

    print("Plugin build is ready: " + str(target))
    print("Server build is ready: " + str(server_target))



if __name__ == "__main__":
    main()
