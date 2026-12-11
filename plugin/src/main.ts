// ./plugin/src/main.ts

/*
 * Version: 0.1.0
 * Project: SyncIO
 * License: Not specified
 * Developer: Egor Urban
 */

import { Plugin } from "obsidian";

import { Connection } from "./connection";
import { SyncIOSettingTab } from "./settings_tab";



export default class SyncIOPlugin extends Plugin {
  private connection: Connection | null = null;


  async onload(): Promise<void> {
    const connection = new Connection(this);
    this.connection = connection;
    await connection.load();
    this.addSettingTab(new SyncIOSettingTab(this, connection));
    this.registerInterval(window.setInterval(() => { void connection.check_connection(); }, 10000));
    this.registerDomEvent(window, "online", () => { void connection.check_connection(true); });
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!document.hidden) {
        void connection.check_connection(true);
      }
    });
    void connection.check_connection(true);
  }


  onunload(): void {
    this.connection?.stop();
  }
}
