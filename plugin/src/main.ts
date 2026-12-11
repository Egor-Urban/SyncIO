// ./plugin/src/main.ts

/*
 * Version: 0.1.0
 * Project: SyncIO
 * Developer: Egor Urban
 */

import { App, Plugin, PluginSettingTab, requestUrl, Setting } from "obsidian";



export default class SyncIOPlugin extends Plugin {
  onload(): void {
    this.addSettingTab(new SyncIOSettingTab(this.app, this));
  }
}


class SyncIOSettingTab extends PluginSettingTab {
  private server_ip = "127.0.0.1";
  private server_port = "8000";
  private secret = "";
  private password = "";
  private check_id = 0;
  private status_el: HTMLElement | null = null;


  constructor(app: App, plugin: SyncIOPlugin) {
    super(app, plugin);
  }


  display(): void {
    this.containerEl.empty();
    this.check_id += 1;

    new Setting(this.containerEl).setName("IP").addText((input) => {
      input.setValue(this.server_ip).onChange((value) => {
        this.server_ip = value;
        this.clear_status();
      });
    });
    new Setting(this.containerEl).setName("Port").addText((input) => {
      input.inputEl.type = "number";
      input.inputEl.min = "1";
      input.inputEl.max = "65535";
      input.setValue(this.server_port).onChange((value) => {
        this.server_port = value;
        this.clear_status();
      });
    });
    new Setting(this.containerEl).setName("Secret").addText((input) => {
      input.inputEl.type = "password";
      input.setValue(this.secret).onChange((value) => {
        this.secret = value;
        this.clear_status();
      });
    });
    new Setting(this.containerEl).setName("Password").addText((input) => {
      input.inputEl.type = "password";
      input.setValue(this.password).onChange((value) => {
        this.password = value;
        this.clear_status();
      });
    });

    new Setting(this.containerEl).addButton((button) => {
      button.setButtonText("Проверить").onClick(async () => {
        button.setDisabled(true);
        try {
          await this.check_connection();
        } finally {
          button.setDisabled(false);
        }
      });
    });
    this.status_el = this.containerEl.createDiv({ attr: { role: "status", "aria-live": "polite" } });
  }


  private clear_status(): void {
    this.check_id += 1;
    this.status_el?.setText("");
  }


  private async check_connection(): Promise<void> {
    const check_id = ++this.check_id;
    this.status_el?.setText("Checking...");
    try {
      const host = this.server_ip.trim();
      const port_text = this.server_port.trim();
      const port = Number(port_text);
      if (!/^[a-zA-Z0-9.:[\]-]+$/.test(host) || !/^\d+$/.test(port_text) || port < 1 || port > 65535 || !this.secret || !this.password) {
        throw new Error("Invalid connection settings");
      }

      let address = host;
      if (host.includes(":") && !host.startsWith("[")) {
        address = `[${host}]`;
      }

      const base_url = new URL(`http://${address}:${port}`).origin;
      const response = await requestUrl({
        url: base_url + "/session",
        method: "POST",
        contentType: "application/json",
        body: JSON.stringify({ secret: this.secret, password: this.password }),
        throw: false,
      });
      if (response.status !== 200 || typeof response.json.token !== "string" || !response.json.token) {
        throw new Error("Unable to connect");
      }

      const session = await requestUrl({
        url: base_url + "/session",
        method: "GET",
        headers: { Authorization: `Bearer ${response.json.token}` },
        throw: false,
      });
      if (session.status !== 200 || typeof session.json.initialized !== "boolean") {
        throw new Error("Unable to connect");
      }

      if (check_id === this.check_id) {
        this.status_el?.setText("✅ Connected");
      }
    } catch {
      if (check_id === this.check_id) {
        this.status_el?.setText("Unable to connect");
      }
    }
  }
}
