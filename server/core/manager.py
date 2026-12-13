# ./server/core/manager.py

import asyncio
import logging
from prompt_toolkit import PromptSession
from prompt_toolkit.history import DummyHistory

from server.core.auth import change_password, change_secret, create_slot, delete_slot, list_slots

log = logging.getLogger(__name__)



class ServerManager:
    def __init__(self):
        self.session = PromptSession(history=DummyHistory())


    async def read_password(self):
        password = await self.session.prompt_async("Slot password: ", is_password=True)
        if not 12 <= len(password) <= 1024:
            print("Use 12 to 1024 characters.")

            return None

        repeat = await self.session.prompt_async("Repeat password: ", is_password=True)
        if password != repeat:
            print("Passwords do not match.")

            return None

        return password


    async def show_slots(self):
        slots = await asyncio.to_thread(list_slots)
        if not slots:
            print("No slots found.")

            return slots

        for number, slot in enumerate(slots, start=1):
            vault_name = slot["vault_name"] or "Not set"
            vault_name = "".join(char if char.isprintable() else "?" for char in vault_name)
            slot_id = slot["secret_hash"]
            print(f"{number}. Vault: {vault_name} | ID: {slot_id}")

        return slots


    async def choose_slot(self):
        slots = await self.show_slots()
        if not slots:
            return None

        choice = (await self.session.prompt_async("Slot number (0 to cancel): ", is_password=False)).strip()
        if choice == "0":
            return None

        if not choice.isascii() or not choice.isdecimal() or not 1 <= int(choice) <= len(slots):
            print("Invalid slot number.")

            return None

        return slots[int(choice) - 1]


    async def add_slot(self):
        password = await self.read_password()
        if password is None:
            return

        secret = await asyncio.to_thread(create_slot, password)
        print(f"Slot secret: {secret}")
        print("Save this secret now. You will need it on each device.")
        print("The server stores only its hash.")


    async def edit_password(self):
        slot = await self.choose_slot()
        if slot is None:
            return

        password = await self.read_password()
        if password is None:
            return

        if await asyncio.to_thread(change_password, slot["secret_hash"], password):
            print("Password changed. All sessions for this slot are closed.")
            print("Enter the new password on each client by hand.")
        else:
            print("Slot was not found.")


    async def remove_slot(self):
        slot = await self.choose_slot()
        if slot is None:
            return

        answer = await self.session.prompt_async("Type DELETE to delete this slot: ", is_password=False)
        if answer.strip() != "DELETE":
            print("Delete canceled.")

            return

        if await asyncio.to_thread(delete_slot, slot["secret_hash"]):
            print("Slot deleted. All sessions for this slot are closed.")
        else:
            print("Slot was not found.")


    async def edit_secret(self):
        slot = await self.choose_slot()
        if slot is None:
            return

        current = await self.session.prompt_async("Current slot secret: ", is_password=True)
        try:
            secret = await asyncio.to_thread(change_secret, slot["secret_hash"], current)
        except ValueError:
            print("Current secret is not correct.")

            return
        if secret is None:
            print("Slot was not found.")

            return

        print(f"New slot secret: {secret}")
        print("All sessions for this slot are closed. Files were kept.")
        print("Enter the new secret on each client by hand.")


    async def run(self):
        while True:
            try:
                print("\n1. Show slots\n2. Create slot\n3. Change password\n4. Delete slot\n5. New slot secret\n0. Stop server")
                choice = (await self.session.prompt_async("> ", is_password=False)).strip()
                if choice == "0":
                    return

                if choice == "1":
                    await self.show_slots()
                elif choice == "2":
                    await self.add_slot()
                elif choice == "3":
                    await self.edit_password()
                elif choice == "4":
                    await self.remove_slot()
                elif choice == "5":
                    await self.edit_secret()
                else:
                    print("Choose a menu number.")
            except (KeyboardInterrupt, EOFError):
                return
            except Exception as error:
                log.error("Server menu action failed (%s)", type(error).__name__)
                print("Unable to run this action. Check the server logs.")
