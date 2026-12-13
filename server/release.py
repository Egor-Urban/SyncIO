# ./server/release.py

# Version: 1.0.0
# Project: SyncIO
# Developer: Egor Urban

import argparse
import base64
import json
import os
import re
import subprocess
import sys
from pathlib import Path

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.core.security import private_directory

PROJECT_DIR = Path(__file__).resolve().parent.parent
KEY_PATH = PROJECT_DIR / "plugin" / ".cache" / "release_key.pem"
RELEASE_PATH = PROJECT_DIR / "server" / "data" / "releases" / "latest.json"



def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--new-key", action="store_true", help="Allow a new signing key. Install the new plugin on all devices.")
    args = parser.parse_args()
    key_source = PROJECT_DIR / "plugin" / "src" / "update_key.ts"
    old_source = key_source.read_text() if key_source.is_file() else ""
    package = json.loads((PROJECT_DIR / "plugin" / "package.json").read_text())
    manifest = json.loads((PROJECT_DIR / "plugin" / "manifest.json").read_text())
    if package["version"] != manifest["version"]:
        raise SystemExit("Plugin versions must match")

    private_directory(KEY_PATH.parent)
    if KEY_PATH.is_symlink():
        raise SystemExit("Release key must not be a link")
    if KEY_PATH.exists():
        KEY_PATH.chmod(0o600)
        key = serialization.load_pem_private_key(KEY_PATH.read_bytes(), password=None)
    else:
        if old_source and not args.new_key:
            raise SystemExit("Release key is missing. Restore it or use --new-key and install the new plugin on all devices.")

        key = ec.generate_private_key(ec.SECP256R1())
        data = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption())
        descriptor = os.open(KEY_PATH, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(descriptor, "wb") as handle:
            handle.write(data)

    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise SystemExit("Release key must use P-256")

    public_key = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    encoded_key = base64.b64encode(public_key).decode()
    source = '// ./plugin/src/update_key.ts\n\nexport const UPDATE_KEY = "' + encoded_key + '";\n'
    old_key = re.search(r"UPDATE_KEY\s*=\s*[\"']([^\"']*)[\"']", old_source)
    if old_source and not args.new_key and (old_key is None or old_key.group(1) != encoded_key):
        raise SystemExit("Release key does not match the plugin key")

    key_source.write_text(source)
    subprocess.run(["npm", "run", "build"], cwd=PROJECT_DIR / "plugin", check=True)
    files = {}
    for name in ("main.js", "manifest.json", "styles.css"):
        path = PROJECT_DIR / "plugin" / name
        if path.is_file():
            files[name] = path.read_text(encoding="utf-8")
    files["LICENSE"] = (PROJECT_DIR / "LICENSE").read_text(encoding="utf-8")

    package = {"files": files}
    payload = json.dumps(package, ensure_ascii=False, separators=(",", ":")).encode()
    signature = key.sign(payload, ec.ECDSA(hashes.SHA256()))
    r, s = decode_dss_signature(signature)
    signature = r.to_bytes(32, "big") + s.to_bytes(32, "big")
    envelope = {"payload": base64.b64encode(payload).decode(), "signature": base64.b64encode(signature).decode()}
    RELEASE_PATH.parent.mkdir(parents=True, exist_ok=True)
    temp_path = RELEASE_PATH.with_suffix(".tmp")
    temp_path.write_text(json.dumps(envelope), encoding="utf-8")
    temp_path.replace(RELEASE_PATH)
    print("Release is ready. Keep release_key.pem safe.")


if __name__ == "__main__":
    main()
