# ./test_client/main.py

# Version: 0.1.0
# Project: SyncIO
# License: Not specified
# Developer: Egor Urban

import ipaddress
import json
from getpass import getpass
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen




def send_request(base_url, method, path, token="", body=None):
    headers = {"Content-Type": "application/json"}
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
        print(f"HTTP {error.code}: {error.read().decode()}")
    except (URLError, TimeoutError, OSError):
        print("Невозможно подключиться")

    return None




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
    token = ""
    while True:
        print("\n1. Авторизация\n2. Проверить сессию\n3. Инициализировать хранилище\n4. Выход из сессии\n5. Проверить закрытый URL\n0. Завершить")
        choice = input("> ").strip()
        if choice == "0":
            break
        if choice == "1":
            token = ""
            body = {"secret": getpass("Secret: "), "password": getpass("Password: ")}
            result = send_request(base_url, "POST", "/session", body=body)
            if result:
                token = result["token"]
                print("Подключено")
        elif choice == "2":
            print(send_request(base_url, "GET", "/session", token))
        elif choice == "3":
            body = {"vault_name": input("Vault name: ").strip(), "encryption": input("E2EE? [y/N]: ").strip().lower() == "y"}
            print(send_request(base_url, "POST", "/initialize", token, body))
        elif choice == "4":
            send_request(base_url, "DELETE", "/session", token)
            token = ""
        elif choice == "5":
            print(send_request(base_url, "GET", "/docs"))
        else:
            print("Выберите пункт меню")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        print("\nЗавершено")
