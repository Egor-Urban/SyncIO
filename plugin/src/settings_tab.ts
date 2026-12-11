// ./plugin/src/settings_tab.ts

import { Plugin, PluginSettingTab, Setting } from "obsidian";

import { Connection } from "./connection";



export class SyncIOSettingTab extends PluginSettingTab {
  private connection: Connection;


  constructor(plugin: Plugin, connection: Connection) {
    super(plugin.app, plugin);
    this.connection = connection;
  }


  display(): void {
    this.containerEl.empty();
    const plugin = this.connection;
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
      button.setButtonText("Проверить").onClick(async () => {
        button.setDisabled(true);
        try {
          await plugin.check_connection(true);
        } finally {
          button.setDisabled(false);
        }
      });
    });
    const status_el = this.containerEl.createDiv({ attr: { role: "status", "aria-live": "polite" } });
    status_el.setText(plugin.status);
    plugin.on_status = (value) => status_el.setText(value);
  }


  hide(): void {
    this.connection.on_status = null;
  }
}
