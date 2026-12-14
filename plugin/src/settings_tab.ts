// ./plugin/src/settings_tab.ts

import { addIcon, ButtonComponent, Notice, Plugin, PluginSettingTab, requireApiVersion, Setting, TextComponent, type SettingDefinitionGroup, type SettingDefinitionRender } from "obsidian";

import syncio_icon from "./assets/syncio.svg";
import { SyncEngine } from "./sync_engine";
import { Connection } from "./connection";
import { SetupTransfer } from "./setup_transfer";
import { is_syncio_plugin } from "./sync_policy";
import { SyncPolicy } from "./sync_types";



type SettingsRow = Omit<SettingDefinitionRender, "render"> & { render: (setting: Setting) => void | (() => void) };
type SettingsSection = Omit<SettingDefinitionGroup, "items" | "type"> & { type: "group"; items: SettingsRow[] };


export class SyncIOSettingTab extends PluginSettingTab {
  private engine: SyncEngine;
  private key = "";
  private encryption = false;
  private start_button: ButtonComponent | null = null;
  private custom_rows = new WeakMap<HTMLElement, () => void>();
  private visible = false;
  private connection: Connection;
  private transfer: SetupTransfer;
  private own_plugin_folder: string;


  constructor(plugin: Plugin, connection: Connection, engine: SyncEngine) {
    super(plugin.app, plugin);
    const icon = syncio_icon.replace('width="856" height="856"', 'width="100" height="100" stroke="none"').replace(/\bframe\b/g, "syncio-frame").replace(/\bdots\b/g, "syncio-dots");
    addIcon("syncio", icon);
    this.icon = "syncio";
    this.containerEl.addClass("syncio-settings");
    this.connection = connection;
    this.engine = engine;
    this.own_plugin_folder = plugin.manifest.dir?.split("/").pop()?.toLowerCase() ?? plugin.manifest.id.toLowerCase();
    this.transfer = new SetupTransfer(plugin, connection, engine, () => this.close_settings());
  }


  getSettingDefinitions(): (SettingsSection | SettingsRow)[] {
    const plugin = this.connection;
    const connection: SettingsSection = {
      type: "group", heading: "Connection", cls: "syncio-section", items: [
        {
          name: "Server address", aliases: ["IP", "Port"],
          render: (setting) => this.render_custom(setting, (container) => this.render_address(container)),
        },
        ...(["secret", "password"] as const).map((field): SettingsRow => ({
          name: field === "secret" ? "Secret" : "Password",
          render: (setting) => {
            setting.setClass("syncio-credential").setClass("syncio-text-setting").addText((input) => {
              input.inputEl.type = "password";
              input.inputEl.setAttribute("aria-label", field === "secret" ? "Secret" : "Password");
              input.setValue(plugin[field]).onChange((value) => {
                plugin[field] = value;
                void plugin.save_connection();
              });
            });
          },
        })),
        {
          name: "Check connection",
          render: (setting) => {
            setting.setClass("syncio-actions").addButton((button) => {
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
          },
        },
      ],
    };

    let encryption_help = "Encrypt files on this device before upload.";
    if (this.engine.info?.encryption) {
      encryption_help = "Enter the vault key on each device.";
    } else if (this.engine.info?.initialized) {
      encryption_help = "Both sides must have no synced files. Deleted file history will be cleared.";
    }
    const encryption: SettingsSection = {
      type: "group", heading: "Encryption", cls: "syncio-section", items: [
        {
          name: "Encryption", desc: encryption_help,
          render: (setting) => {
            setting.addToggle((toggle) => {
              const initialized = this.engine.info?.initialized;
              toggle.setValue(initialized ? this.engine.info?.encryption === true : this.encryption)
                .setDisabled(this.engine.info?.encryption ?? false)
                .onChange(async (value) => {
                  if (this.engine.info?.initialized && value) {
                    try {
                      await this.engine.enable_encryption(this.key);
                    } catch (error) {
                      new Notice(String(error));
                    }
                    this.refresh_settings();
                  } else {
                    this.encryption = value;
                  }
                });
            });
          },
        },
        {
          name: "Encryption key",
          render: (setting) => {
            setting.setClass("syncio-text-setting").addText((input) => {
              input.inputEl.type = "password";
              input.inputEl.setAttribute("aria-label", "Encryption key");
              input.setValue(this.key).onChange((value) => { this.key = value; });
            });
          },
        },
      ],
    };

    const sync: SettingsSection = {
      type: "group", heading: "Sync settings", cls: "syncio-section", items: [
        ...(["plugins", "themes"] as const).flatMap((kind): SettingsRow[] => {
          const flag = `${kind}_enabled` as const;
          return [
            {
              name: "Sync " + kind,
              desc: kind === "plugins" ? "Sync files, settings, and enabled state for selected community plugins." : undefined,
              render: (setting) => {
                setting.addToggle((toggle) => {
                  toggle.setValue(this.engine.policy[flag]).onChange((value) => this.save_policy({ ...this.engine.policy, [flag]: value }));
                });
              },
            },
            {
              name: kind === "plugins" ? "Plugin selection" : "Theme selection",
              visible: () => this.engine.policy[flag],
              render: (setting) => this.render_custom(setting, (container) => {
                const choices = container.createDiv({ cls: "syncio-choices" });
                void this.show_choices(kind, this.engine.policy[kind], choices).catch((error) => {
                  if (choices.isConnected) {
                    new Notice(String(error));
                  }
                });
              }),
            },
          ];
        }),
        {
          name: "Sync other config files",
          render: (setting) => {
            setting.addToggle((toggle) => {
              toggle.setValue(this.engine.policy.configs).onChange((value) => this.save_policy({ ...this.engine.policy, configs: value }));
            });
          },
        },
      ],
    };

    return [
      { name: "Connection status", searchable: false, render: (setting) => this.render_custom(setting, (container) => this.render_status(container)) },
      connection, encryption, sync,
      { name: "Start sync", render: (setting) => this.render_custom(setting, (container) => this.render_start(container)) },
      {
        name: "Transfer settings", aliases: ["Create link", "Import settings"],
        render: (setting) => this.render_custom(setting, (container) => this.transfer.mount(container, () => this.encryption, () => this.key)),
      },
    ];
  }


  // Obsidian versions before 1.13 render the same rows through display().
  display(): void {
    this.render_legacy();
  }


  private render_legacy(): void {
    this.containerEl.empty();
    for (const entry of this.getSettingDefinitions()) {
      if ("type" in entry) {
        const section = this.containerEl.createDiv({ cls: "syncio-section" });
        new Setting(section).setName(entry.heading ?? "").setHeading().setClass("syncio-section-title");
        for (const row of entry.items) {
          this.render_legacy_row(section, row);
        }
      } else {
        this.render_legacy_row(this.containerEl, entry);
      }
    }
  }


  private render_legacy_row(container: HTMLElement, row: SettingsRow): void {
    if (row.visible === false || (typeof row.visible === "function" && !row.visible())) {
      return;
    }
    const setting = new Setting(container).setName(row.name);
    if (row.desc) {
      setting.setDesc(row.desc);
    }
    row.render(setting);
  }


  private refresh_settings(): void {
    if (!this.visible) {
      return;
    }
    if (requireApiVersion("1.13.0")) {
      this.update();
    } else {
      this.render_legacy();
    }
  }


  private async save_policy(policy: SyncPolicy): Promise<void> {
    try {
      await this.engine.save_policy(policy);
    } catch (error) {
      new Notice(String(error));
      this.refresh_settings();
    }
  }


  private render_custom(setting: Setting, render: (container: HTMLElement) => void | (() => void)): () => void {
    setting.setClass("syncio-custom-row");
    const row = setting.settingEl;
    this.custom_rows.get(row)?.();
    const container = row.createDiv({ cls: "syncio-row-content" });
    const unmount = render(container);
    const cleanup = () => {
      if (this.custom_rows.get(row) === cleanup) {
        this.custom_rows.delete(row);
        unmount?.();
        container.remove();
      }
    };
    this.custom_rows.set(row, cleanup);

    return cleanup;
  }


  private render_status(container: HTMLElement): () => void {
    this.visible = true;
    const plugin = this.connection;
    const status = container.createDiv({ cls: "syncio-status", attr: { role: "status", "aria-live": "polite", "aria-atomic": "true" } });
    const connection_status = status.createDiv({ cls: "syncio-status-title" });
    const sync_status = status.createDiv({ cls: "syncio-status-detail" });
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
      const title = plugin.status.replace(/^✅\s*/, "");
      connection_status.setText(title);
      sync_status.setText(this.engine.status === title ? "" : this.engine.status);
      this.start_button?.setDisabled(this.engine.is_running());
    };
    plugin.on_status = update_status;
    this.engine.on_status = update_status;
    this.engine.on_policy = () => this.refresh_settings();
    this.engine.on_info = () => this.refresh_settings();
    update_status();

    return () => {
      if (plugin.on_status === update_status) {
        plugin.on_status = null;
        this.engine.on_status = null;
        this.engine.on_policy = null;
        this.engine.on_info = null;
      }
    };
  }


  private render_address(container: HTMLElement): void {
    const plugin = this.connection;
    const address = container.createDiv({ cls: "syncio-address" });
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
  }


  private render_start(container: HTMLElement): void {
    container.createDiv({ cls: "syncio-warning", text: "Sync also sends file changes and deletions to your other devices. Keep a backup before the first sync. Keep your encryption key safe: it cannot be restored." });
    new Setting(container).setClass("syncio-actions").addButton((button) => {
      this.start_button = button;
      button.setButtonText("Start").setCta().setDisabled(this.engine.is_running()).onClick(async () => {
        button.setDisabled(true);
        try {
          await this.engine.start(this.encryption, this.key);
          if (this.engine.is_running()) {
            this.close_settings();
          } else {
            this.refresh_settings();
          }
        } finally {
          button.setDisabled(this.engine.is_running());
        }
      });
    });
  }


  private close_settings(): void {
    const app = this.app as typeof this.app & { setting?: { close(): void } };
    app.setting?.close();
  }


  private async show_choices(kind: "plugins" | "themes", selected: string[], container: HTMLElement): Promise<void> {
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
    if (!container.isConnected) {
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

          await this.save_policy({ ...this.engine.policy, [kind]: [...next] });
        });
      });
    }
  }


  hide(): void {
    this.visible = false;
    this.transfer.close();
    this.start_button = null;
    this.connection.on_status = null;
    this.engine.on_status = null;
    this.engine.on_policy = null;
    this.engine.on_info = null;
  }
}
