# ./build.py

# Version: 1.0.0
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
BUILD_DIR = PROJECT_DIR / "build"



def main():
    manifest = json.loads((PLUGIN_DIR / "manifest.json").read_text(encoding="utf-8"))
    package = json.loads((PLUGIN_DIR / "package.json").read_text(encoding="utf-8"))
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
    if target.is_symlink():
        raise ValueError("Plugin build directory must not be a link")

    subprocess.run([npm_path, "run", "build"], cwd=PLUGIN_DIR, check=True)
    BUILD_DIR.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".syncio-", dir=BUILD_DIR) as temporary:
        ready = Path(temporary) / target.name
        ready.mkdir()
        for name in ("main.js", "manifest.json", "styles.css"):
            shutil.copy2(PLUGIN_DIR / name, ready / name)
        shutil.copy2(PROJECT_DIR / "LICENSE", ready / "LICENSE")
        if target.exists():
            target.rename(Path(temporary) / "previous")
        try:
            ready.rename(target)
        except OSError:
            previous = Path(temporary) / "previous"
            if previous.exists():
                previous.rename(target)
            raise

    print("Plugin build is ready: " + str(target))



if __name__ == "__main__":
    main()
