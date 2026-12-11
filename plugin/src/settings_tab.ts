// ./plugin/src/settings_tab.ts

import { ButtonComponent, Notice, Plugin, PluginSettingTab, Setting } from "obsidian";

import { SyncEngine } from "./sync_engine";
import { Connection } from "./connection";



export class SyncIOSettingTab extends PluginSettingTab {
  private engine: SyncEngine;
  private key = "";
  private encryption = false;
  private render_id = 0;
  private connection: Connection;


  constructor(plugin: Plugin, connection: Connection, engine: SyncEngine) {
    super(plugin.app, plugin);
    this.connection = connection;
    this.engine = engine;
  }


  display(): void {
    this.render_id += 1;
    this.containerEl.empty();
    const plugin = this.connection;
    new Setting(this.containerEl).setName("HTTPS").addToggle((toggle) => {
      toggle.setValue(plugin.protocol === "https").onChange((value) => {
        plugin.protocol = value ? "https" : "http";
        void plugin.save_connection();
      });
    });
    new Setting(this.containerEl).setName("IP").addText((input) => {
      input.setValue(plugin.server_ip).onChange((value) => {
        plugin.server_ip = value;
        void plugin.save_connection();
      });
    });
    new Setting(this.containerEl).setName("Port").addText((input) => {
      input.inputEl.type = "number";
      input.inputEl.min = "1";
      input.inputEl.max = "65535";
      input.setValue(plugin.server_port).onChange((value) => {
        plugin.server_port = value;
        void plugin.save_connection();
      });
    });
    new Setting(this.containerEl).setName("Secret").addText((input) => {
      input.inputEl.type = "password";
      input.setValue(plugin.secret).onChange((value) => {
        plugin.secret = value;
        void plugin.save_connection();
      });
    });
    new Setting(this.containerEl).setName("Password").addText((input) => {
      input.inputEl.type = "password";
      input.setValue(plugin.password).onChange((value) => {
        plugin.password = value;
        void plugin.save_connection();
      });
    });
    new Setting(this.containerEl).addButton((button) => {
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
    const status_el = this.containerEl.createDiv({ attr: { role: "status", "aria-live": "polite" } });
    status_el.setText(plugin.status);
    plugin.on_status = (value) => status_el.setText(value);
    const sync_status = this.containerEl.createDiv({ attr: { role: "status", "aria-live": "polite" } });
    sync_status.setText(this.engine.status);
    let start_button: ButtonComponent | null = null;
    this.engine.on_status = () => {
      sync_status.setText(this.engine.status);
      start_button?.setDisabled(this.engine.is_running());
    };
    this.engine.on_policy = () => this.display();
    this.engine.on_info = () => this.display();
    let encryption_help = "Encrypt files on this device before upload.";
    if (this.engine.info?.encryption) {
      encryption_help = "Enter the vault key on each device.";
    } else if (this.engine.info?.initialized) {
      encryption_help = "Both sides must have no synced files. Deleted file history will be cleared.";
    }
    new Setting(this.containerEl).setName("Encryption").setDesc(encryption_help).addToggle((toggle) => {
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
    new Setting(this.containerEl).setName("Encryption key").addText((input) => {
      input.inputEl.type = "password";
      input.setValue(this.key).onChange((value) => { this.key = value; });
    });
    new Setting(this.containerEl).addButton((button) => {
      start_button = button;
      button.setButtonText("Start").setDisabled(this.engine.is_running()).onClick(async () => {
        button.setDisabled(true);
        try {
          await this.engine.start(this.encryption, this.key);
          this.display();
        } finally {
          button.setDisabled(false);
        }
      });
    });
    for (const kind of ["plugins", "themes"] as const) {
      const flag = `${kind}_enabled` as const;
      new Setting(this.containerEl).setName("Sync " + kind).setDesc("Choose items below.").addToggle((toggle) => {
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
    }
    new Setting(this.containerEl).setName("Sync other config files").addToggle((toggle) => {
      toggle.setValue(this.engine.policy.configs).onChange(async (value) => {
        try {
          await this.engine.save_policy({ ...this.engine.policy, configs: value });
        } catch (error) {
          new Notice(String(error));
          this.display();
        }
      });
    });
    void this.show_choices("plugins", this.engine.policy.plugins, this.render_id);
    void this.show_choices("themes", this.engine.policy.themes, this.render_id);
  }


  private async show_choices(kind: "plugins" | "themes", selected: string[], render_id: number): Promise<void> {
    const flag = `${kind}_enabled` as const;
    if (!this.engine.policy[flag]) {
      return;
    }

    const container = this.containerEl;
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
      if (id === "syncio") {
        continue;
      }

      new Setting(container).setName(kind + ": " + id).addToggle((toggle) => {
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
    this.render_id += 1;
    this.connection.on_status = null;
    this.engine.on_status = null;
    this.engine.on_policy = null;
    this.engine.on_info = null;
  }
}
