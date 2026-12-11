# ./server/manage.py

# Version: 0.1.0
# Project: SyncIO
# License: Not specified
# Developer: Egor Urban

from getpass import getpass

from server.core.auth import create_slot




def main():
    password = getpass("Slot password: ")
    if not password or password != getpass("Repeat password: "):
        raise SystemExit("Passwords must match and must not be empty")

    secret = create_slot(password)
    print(f"Slot secret: {secret}")


if __name__ == "__main__":
    main()
