// ./plugin/src/settings_tab.ts

import { addIcon, ButtonComponent, Notice, Plugin, PluginSettingTab, Setting, TextComponent } from "obsidian";

import syncio_icon from "./assets/syncio.svg";
import { SyncEngine } from "./sync_engine";
import { Connection } from "./connection";
import { SetupTransfer } from "./setup_transfer";
import { is_syncio_plugin } from "./sync_policy";



export class SyncIOSettingTab extends PluginSettingTab {
  private engine: SyncEngine;
  private key = "";
  private encryption = false;
  private render_id = 0;
  private connection: Connection;
  private transfer: SetupTransfer;
  private own_plugin_folder: string;


  constructor(plugin: Plugin, connection: Connection, engine: SyncEngine) {
    super(plugin.app, plugin);
    const icon = syncio_icon.replace('width="856" height="856"', 'width="100" height="100" stroke="none"').replace(/\bframe\b/g, "syncio-frame").replace(/\bdots\b/g, "syncio-dots");
    addIcon("syncio", icon);
    this.icon = "syncio";
    this.connection = connection;
    this.engine = engine;
    this.own_plugin_folder = plugin.manifest.dir?.split("/").pop()?.toLowerCase() ?? plugin.manifest.id.toLowerCase();
    this.transfer = new SetupTransfer(plugin, connection, engine, () => this.close_settings());
  }


  display(): void {
    this.render_id += 1;
    this.containerEl.empty();
    this.containerEl.addClass("syncio-settings");
    const plugin = this.connection;
    const status = this.containerEl.createDiv({ cls: "syncio-status", attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" } });
    const connection_status = status.createDiv({ cls: "syncio-status-title" });
    const sync_status = status.createDiv({ cls: "syncio-status-detail" });
    let start_button: ButtonComponent | null = null;
    const update_status = () => {
      let state = "waiting";
      if (plugin.status === "✅ Connected") {
        state = "connected";
        if (/Unable|Invalid|failed|Retrying|conflict/i.test(this.engine.status)) {
          state = "error";
        }
      }
      if (/Unable|Invalid|failed|Retrying|HTTPS is required/i.test(plugin.status)) {
        state = "error";
      }
      status.setAttribute("data-state", state);
      connection_status.setText(plugin.status.replace(/^✅\s*/, ""));
      sync_status.setText(this.engine.status);
      start_button?.setDisabled(this.engine.is_running());
    };
    plugin.on_status = update_status;
    this.engine.on_status = update_status;
    this.engine.on_policy = () => this.display();
    this.engine.on_info = () => this.display();
    update_status();

    const connection = this.section("Connection");
    const address = connection.createDiv({ cls: "syncio-address" });
    const ip_field = address.createDiv({ cls: "syncio-ip" });
    const ip_label = ip_field.createEl("label", { text: "IP" });
    const ip_input = new TextComponent(ip_label);
    ip_input.inputEl.setAttribute("aria-label", "IP");
    ip_input.inputEl.autocapitalize = "off";
    ip_input.inputEl.spellcheck = false;
    ip_input.setValue(plugin.server_ip).onChange((value) => {
      plugin.server_ip = value;
      void plugin.save_connection();
    });
    const port_field = address.createDiv({ cls: "syncio-port" });
    const port_label = port_field.createEl("label", { text: "Port" });
    const port_input = new TextComponent(port_label);
    port_input.inputEl.type = "number";
    port_input.inputEl.min = "1";
    port_input.inputEl.max = "65535";
    port_input.inputEl.setAttribute("aria-label", "Port");
    port_input.setValue(plugin.server_port).onChange((value) => {
      plugin.server_port = value;
      void plugin.save_connection();
    });
    new Setting(connection).setClass("syncio-credential").setName("Secret").addText((input) => {
      input.inputEl.type = "password";
      input.inputEl.setAttribute("aria-label", "Secret");
      input.setValue(plugin.secret).onChange((value) => {
        plugin.secret = value;
        void plugin.save_connection();
      });
    });
    new Setting(connection).setClass("syncio-credential").setName("Password").addText((input) => {
      input.inputEl.type = "password";
      input.inputEl.setAttribute("aria-label", "Password");
      input.setValue(plugin.password).onChange((value) => {
        plugin.password = value;
        void plugin.save_connection();
      });
    });
    new Setting(connection).setClass("syncio-actions").addButton((button) => {
      button.setButtonText("Check").onClick(async () => {
        button.setDisabled(true);
        try {
          await plugin.check_connection(true);
          if (plugin.status === "✅ Connected") {
            await this.engine.refresh_info();
          }
        } catch (error) {
          new Notice(String(error));
        } finally {
          button.setDisabled(false);
        }
      });
    });

    const encryption = this.section("Encryption");
    let encryption_help = "Encrypt files on this device before upload.";
    if (this.engine.info?.encryption) {
      encryption_help = "Enter the vault key on each device.";
    } else if (this.engine.info?.initialized) {
      encryption_help = "Both sides must have no synced files. Deleted file history will be cleared.";
    }
    new Setting(encryption).setName("Encryption").setDesc(encryption_help).addToggle((toggle) => {
      toggle.setValue(this.engine.info?.initialized ? this.engine.info.encryption : this.encryption).setDisabled(this.engine.info?.encryption ?? false).onChange(async (value) => {
        if (this.engine.info?.initialized && value) {
          try {
            await this.engine.enable_encryption(this.key);
          } catch (error) {
            new Notice(String(error));
          }
          this.display();
        } else {
          this.encryption = value;
        }
      });
    });
    new Setting(encryption).setName("Encryption key").addText((input) => {
      input.inputEl.type = "password";
      input.inputEl.setAttribute("aria-label", "Encryption key");
      input.setValue(this.key).onChange((value) => { this.key = value; });
    });

    const settings = this.section("Sync settings");
    for (const kind of ["plugins", "themes"] as const) {
      const flag = `${kind}_enabled` as const;
      new Setting(settings).setName("Sync " + kind).addToggle((toggle) => {
        toggle.setValue(this.engine.policy[flag]).onChange(async (value) => {
          try {
            await this.engine.save_policy({ ...this.engine.policy, [flag]: value });
            this.display();
          } catch (error) {
            new Notice(String(error));
            this.display();
          }
        });
      });
      const choices = settings.createDiv({ cls: "syncio-choices" });
      void this.show_choices(kind, this.engine.policy[kind], this.render_id, choices).catch((error) => new Notice(String(error)));
    }
    new Setting(settings).setName("Sync other config files").addToggle((toggle) => {
      toggle.setValue(this.engine.policy.configs).onChange(async (value) => {
        try {
          await this.engine.save_policy({ ...this.engine.policy, configs: value });
        } catch (error) {
          new Notice(String(error));
          this.display();
        }
      });
    });

    this.containerEl.createDiv({ cls: "syncio-warning", text: "Sync also sends file changes and deletions to your other devices. Keep a backup before the first sync. Keep your encryption key safe: it cannot be restored." });
    new Setting(this.containerEl).setClass("syncio-actions").addButton((button) => {
      start_button = button;
      button.setButtonText("Start").setCta().setDisabled(this.engine.is_running()).onClick(async () => {
        button.setDisabled(true);
        try {
          await this.engine.start(this.encryption, this.key);
          if (this.engine.is_running()) {
            this.close_settings();
          } else {
            this.display();
          }
        } finally {
          button.setDisabled(this.engine.is_running());
        }
      });
    });
    this.transfer.mount(this.containerEl, () => this.encryption, () => this.key);
  }


  private close_settings(): void {
    const app = this.app as typeof this.app & { setting?: { close(): void } };
    app.setting?.close();
  }


  private section(name: string): HTMLElement {
    const section = this.containerEl.createDiv({ cls: "syncio-section" });
    section.createEl("h3", { cls: "syncio-section-title", text: name });

    return section;
  }


  private async show_choices(kind: "plugins" | "themes", selected: string[], render_id: number, container: HTMLElement): Promise<void> {
    const flag = `${kind}_enabled` as const;
    if (!this.engine.policy[flag]) {
      return;
    }

    const directory = this.app.vault.configDir + "/" + kind;
    const ids = new Set(selected);
    if (await this.app.vault.adapter.exists(directory)) {
      const entries = await this.app.vault.adapter.list(directory);
      for (const folder of entries.folders) {
        ids.add(folder.split("/").pop()!);
      }
    }
    if (render_id !== this.render_id || !container.isConnected) {
      return;
    }

    for (const id of [...ids].sort()) {
      if (kind === "plugins" && (is_syncio_plugin(id) || id.toLowerCase() === this.own_plugin_folder)) {
        continue;
      }

      new Setting(container).setName(id).addToggle((toggle) => {
        toggle.setValue(selected.includes(id)).onChange(async (value) => {
          const next = new Set(this.engine.policy[kind]);
          if (value) {
            next.add(id);
          } else {
            next.delete(id);
          }

          try {
            await this.engine.save_policy({ ...this.engine.policy, [kind]: [...next] });
          } catch (error) {
            new Notice(String(error));
            this.display();
          }
        });
      });
    }
  }


  hide(): void {
    this.transfer.close();
    this.render_id += 1;
    this.connection.on_status = null;
    this.engine.on_status = null;
    this.engine.on_policy = null;
    this.engine.on_info = null;
  }
}
