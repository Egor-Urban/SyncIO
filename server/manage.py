# ./server/manage.py

# Version: 0.1.0
# Project: SyncIO
# License: Not specified
# Developer: Egor Urban

import sys
from getpass import getpass
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from server.core.auth import change_password, create_slot, delete_slot, list_slots




def read_password():
    password = getpass("Slot password: ")
    if not password or len(password) > 1024:
        print("Use 1 to 1024 characters.")

        return None

    if password != getpass("Repeat password: "):
        print("Passwords do not match.")

        return None

    return password


def show_slots():
    slots = list_slots()
    if not slots:
        print("No slots found.")

        return slots

    for number, slot in enumerate(slots, start=1):
        vault_name = slot["vault_name"] or "Not set"
        slot_id = slot["secret_hash"]
        print(f"{number}. Vault: {vault_name} | ID: {slot_id}")

    return slots


def choose_slot():
    slots = show_slots()
    if not slots:
        return None

    choice = input("Slot number (0 to cancel): ").strip()
    if choice == "0":
        return None

    if not choice.isascii() or not choice.isdecimal() or not 1 <= int(choice) <= len(slots):
        print("Invalid slot number.")

        return None

    return slots[int(choice) - 1]



def add_slot():
    password = read_password()
    if password is None:
        return

    secret = create_slot(password)
    print(f"Slot secret: {secret}")
    print("Save this secret now. You will need it on each device.")
    print("The server stores only its hash.")


def edit_password():
    slot = choose_slot()
    if slot is None:
        return

    password = read_password()
    if password is None:
        return

    if change_password(slot["secret_hash"], password):
        print("Password changed. All sessions for this slot are closed.")
    else:
        print("Slot was not found.")


def remove_slot():
    slot = choose_slot()
    if slot is None:
        return

    if input("Type DELETE to delete this slot: ").strip() != "DELETE":
        print("Delete canceled.")

        return

    if delete_slot(slot["secret_hash"]):
        print("Slot deleted. All sessions for this slot are closed.")
    else:
        print("Slot was not found.")


def main():
    while True:
        print("\n1. Show slots\n2. Create slot\n3. Change password\n4. Delete slot\n0. Exit")
        choice = input("> ").strip()
        if choice == "0":
            return

        if choice == "1":
            show_slots()
        elif choice == "2":
            add_slot()
        elif choice == "3":
            edit_password()
        elif choice == "4":
            remove_slot()
        else:
            print("Choose a menu number.")


if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        print("\nClosed.")
