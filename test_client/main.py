# ./test_client/main.py

# Version: 1.0.0
# Project: SyncIO
# Developer: Egor Urban

import base64
import hashlib
import ipaddress
import json
import secrets
import uuid
from getpass import getpass
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

CLIENT_ID = str(uuid.uuid4())



def send_request(base_url, method, path, token="", body=None):
    headers = {"Content-Type": "application/json", "X-SyncIO-Client": CLIENT_ID, "X-SyncIO-Platform": "test", "X-SyncIO-Data-Context": "1"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    data = None
    if body is not None:
        data = json.dumps(body).encode()

    request = Request(base_url + path, data=data, headers=headers, method=method)
    try:
        with urlopen(request, timeout=10) as response:
            payload = response.read()
            result = {}
            if payload:
                result = json.loads(payload)

            print(f"HTTP {response.status}")

            return result
    except HTTPError as error:
        print(f"HTTP {error.code}: Unable to connect")
    except (URLError, TimeoutError, OSError, json.JSONDecodeError):
        print("Unable to connect")

    return None



def make_crypto_data():
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    password = getpass("Encryption key: ")
    if len(password) < 16:
        raise ValueError("Use an encryption key with at least 16 characters")

    salt = secrets.token_bytes(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 600000, dklen=64)
    nonce = secrets.token_bytes(12)
    encrypted = AESGCM(key[:32]).encrypt(nonce, b"SyncIO key check v1", b"key-check")

    return {"salt": base64.b64encode(salt).decode(), "check": base64.b64encode(nonce + encrypted).decode()}



def main():
    address = ipaddress.ip_address(input("IP [127.0.0.1]: ").strip() or "127.0.0.1")
    port = int(input("Port [8000]: ").strip() or "8000")
    if not 1 <= port <= 65535:
        raise SystemExit("Invalid port")

    host = str(address)
    if address.version == 6:
        host = f"[{address}]"

    scheme = "http"
    if input("HTTPS? [y/N]: ").strip().lower() == "y":
        scheme = "https"

    base_url = f"{scheme}://{host}:{port}"
    local = False
    for value in ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7"):
        network = ipaddress.ip_network(value)
        if address.version == network.version and address in network:
            local = True
    if scheme != "https" and not local:
        raise SystemExit("Use HTTPS for a public server")
    token = ""
    while True:
        print("\n1. Log in\n2. Check session\n3. Set up vault\n4. Log out\n5. Check closed URL\n6. Read sync settings\n7. Read changes\n0. Exit")
        choice = input("> ").strip()
        if choice == "0":
            break
        if choice == "1":
            token = ""
            body = {"secret": getpass("Secret: "), "password": getpass("Password: ")}
            result = send_request(base_url, "POST", "/session", body=body)
            if isinstance(result, dict) and isinstance(result.get("token"), str) and result["token"]:
                token = result["token"]
                print("Connected")
            elif result is not None:
                print("Unable to connect")
        elif choice == "2":
            print(send_request(base_url, "GET", "/session", token))
        elif choice == "3":
            body = {"vault_name": input("Vault name: ").strip(), "encryption": input("E2EE? [y/N]: ").strip().lower() == "y"}
            if body["encryption"]:
                try:
                    body["crypto"] = make_crypto_data()
                except ImportError:
                    print("Run this client with server/.venv/bin/python to use encryption")
                    continue
                except ValueError as error:
                    print(error)
                    continue
            print(send_request(base_url, "POST", "/initialize", token, body))
        elif choice == "4":
            send_request(base_url, "DELETE", "/session", token)
            token = ""
        elif choice == "5":
            print(send_request(base_url, "GET", "/docs"))
        elif choice == "6":
            print(send_request(base_url, "GET", "/settings", token))
        elif choice == "7":
            print(send_request(base_url, "GET", "/changes", token))
        else:
            print("Choose a menu number")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        print("\nClosed")
    except ValueError:
        print("Enter a valid IP and port")
