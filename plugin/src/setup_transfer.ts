// ./plugin/src/setup_transfer.ts

import { Notice, Plugin, Setting } from "obsidian";

import { Connection } from "./connection";
import { hash_bytes, VaultCrypto } from "./crypto";
import { encryption_key_id, read_encryption_key } from "./secret_store";
import { encode_setup, SetupData } from "./setup_data";
import { SetupModal } from "./setup_modal";
import { SyncEngine } from "./sync_engine";
import { read_slot } from "./server_data";
import { as_record } from "./validation";



export class SetupTransfer {
  private plugin: Plugin;
  private connection: Connection;
  private engine: SyncEngine;
  private on_ready: () => void;
  private view = 0;
  private expires: number | null = null;
  private modal: SetupModal | null = null;
  private output: HTMLElement | null = null;


  constructor(plugin: Plugin, connection: Connection, engine: SyncEngine, on_ready: () => void) {
    this.plugin = plugin;
    this.connection = connection;
    this.engine = engine;
    this.on_ready = on_ready;
    plugin.register(() => this.close());
  }


  mount(container: HTMLElement, get_encryption: () => boolean, get_key: () => string): () => void {
    this.clear_export();
    const details = container.createEl("details", { cls: "syncio-transfer" });
    details.createEl("summary", { text: "Transfer settings" });
    const content = details.createDiv({ cls: "syncio-transfer-content" });
    content.createEl("p", { text: "Copy the encrypted link using your device's Copy action and open SyncIO on the other device to import it. One use, 5 minutes, 5 code attempts. Only a random key share is kept on the server. Send the link and code separately." });
    new Setting(content).setClass("syncio-actions").addButton((button) => {
      button.setButtonText("Import").onClick(() => {
        this.modal?.close();
        this.modal = new SetupModal(this.plugin.app, (data) => this.import_settings(data), (server, id, proof) => this.redeem(server, id, proof));
        this.modal.open();
      });
    }).addButton((button) => {
      button.setButtonText("Create link").onClick(() => this.show_export(get_encryption(), get_key()));
    });
    const output = content.createDiv({ cls: "syncio-transfer-output", attr: { "aria-live": "polite" } });
    this.output = output;
    details.addEventListener("toggle", () => {
      if (!details.open && this.output === output) {
        this.clear_export();
      }
    });

    return () => {
      if (this.output === output) {
        this.clear_export();
        this.output = null;
      }
    };
  }


  private async show_export(encryption: boolean, key: string): Promise<void> {
    this.clear_export();
    const view = this.view;
    const output = this.output!;
    output.setText("Building setup link...");
    try {
      const connection = this.connection;
      if (!connection.secret || !connection.password) {
        throw new Error("Set up a connection on this device first.");
      }
      await connection.check_connection(true);
      if (connection.status !== "✅ Connected") {
        throw new Error("Connect to the server before creating a link.");
      }
      const version = connection.get_version();
      const response = await connection.request("GET", "/session");
      if (response.status !== 200) {
        throw new Error("Unable to read server settings");
      }
      const name = this.plugin.app.vault.getName();
      const slot = read_slot(response.json);
      if (slot.initialized && slot.vault_name !== name) {
        throw new Error("Open the vault named " + slot.vault_name);
      }
      const namespace = await hash_bytes(new TextEncoder().encode(connection.base_url() + "/" + connection.get_data_context() + "/" + name));
      const encrypted = slot.initialized ? slot.encryption : encryption;
      const encryption_key = read_encryption_key(this.plugin.app, namespace) || key;
      if (encrypted && !encryption_key) {
        throw new Error("Enter the encryption key before creating a link.");
      }
      if (encrypted && slot.initialized) {
        if (!slot.crypto) {
          throw new Error("Encryption key data is missing");
        }
        await new VaultCrypto().verify(encryption_key, slot.crypto);
      }
      const data: SetupData = { v: 1, server: connection.base_url(), secret: connection.secret, data_context: connection.get_data_context(), password: connection.password, key: encrypted ? encryption_key : "", vault_name: name, encryption: encrypted, policy: this.engine.policy, expires: Date.now() + 5 * 60 * 1000 };
      const setup = await encode_setup(data);
      const uploaded = await connection.request("POST", "/transfers", setup.grant);
      if (uploaded.status !== 200) {
        throw new Error("Update the server before creating a setup link.");
      }
      if (view !== this.view || !output.isConnected || version !== connection.get_version()) {
        return;
      }
      output.empty();
      const input = output.createEl("textarea", { cls: "syncio-setup-link", attr: { readonly: "", "aria-label": "Encrypted setup link", spellcheck: "false" } });
      input.value = setup.link;
      output.createDiv({ cls: "syncio-setup-code", text: "Code: " + setup.code });
      output.createDiv({ cls: "syncio-transfer-note", text: "Valid for 5 minutes. Use the same vault name: " + name });
      new Setting(output).setClass("syncio-actions").addButton((button) => {
        button.setButtonText("Select link").onClick(() => {
          input.focus();
          input.select();
        });
      });
      this.expires = window.setTimeout(() => {
        this.clear_export();
        output.setText("Link has expired. Create a new link.");
      }, Math.max(0, setup.expires - Date.now()));
    } catch (error) {
      if (view === this.view && output.isConnected) {
        output.setText(error instanceof Error ? error.message : "Unable to create setup link");
      }
    }
  }


  private async import_settings(data: SetupData): Promise<void> {
    const name = this.plugin.app.vault.getName();
    if (name !== data.vault_name) {
      throw new Error("Open or create the vault named " + data.vault_name + ", then import again.");
    }
    await this.engine.change_setup(async () => {
      await this.connection.use_settings(data.server, data.secret, data.password, data.data_context ?? data.secret, data.encryption);
      await this.connection.save_local({ draft_policy: data.policy });
      this.engine.policy = data.policy;
      await this.connection.check_connection(true);
      const namespace = await hash_bytes(new TextEncoder().encode(this.connection.base_url() + "/" + this.connection.get_data_context() + "/" + name));
      if (data.encryption) {
        this.plugin.app.secretStorage.setSecret(encryption_key_id(namespace), data.key);
      }
    });
    if (this.connection.status !== "✅ Connected") {
      throw new Error("Settings were imported. Unable to connect. Check the server.");
    }
    await this.engine.start(data.encryption, data.key);
    if (!this.engine.is_running()) {
      throw new Error(this.engine.status);
    }
    new Notice("Settings imported. Sync is on.");
    this.on_ready();
  }


  private async redeem(server: string, id: string, proof: string): Promise<string> {
    const body = JSON.stringify({ id, proof });
    const response = await this.connection.send({ url: server + "/transfers/redeem", method: "POST", contentType: "application/json", body, throw: false });
    const share = response.status === 200 ? as_record(response.json)?.share : undefined;
    if (typeof share !== "string") {
      throw new Error("Wrong code, expired link, or link already used. Create a new link after 5 failed attempts.");
    }

    return share;
  }


  private clear_export(): void {
    this.view++;
    this.output?.empty();
    if (this.expires !== null) {
      window.clearTimeout(this.expires);
      this.expires = null;
    }
  }


  close(): void {
    this.clear_export();
    this.modal?.close();
    this.modal = null;
    this.output = null;
  }
}
