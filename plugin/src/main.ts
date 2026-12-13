// ./plugin/src/main.ts

/*
 * Version: 0.2.2
 * Project: SyncIO
 * License: MIT
 * Developer: Egor Urban
 */

import { Plugin, TFolder } from "obsidian";

import { Connection } from "./connection";
import { Updater } from "./updater";
import { SyncEngine } from "./sync_engine";
import { SyncIOSettingTab } from "./settings_tab";



export default class SyncIOPlugin extends Plugin {
  private engine: SyncEngine | null = null;
  private connection: Connection | null = null;


  async onload(): Promise<void> {
    const connection = new Connection(this);
    this.connection = connection;
    await new Updater(this, connection).recover();
    await connection.load();
    const engine = new SyncEngine(this, connection);
    this.engine = engine;
    this.addSettingTab(new SyncIOSettingTab(this, connection, engine));
    this.registerInterval(window.setInterval(() => engine.poll(), 1000));
    this.registerEvent(this.app.vault.on("modify", (file) => engine.changed(file.path)));
    this.registerEvent(this.app.vault.on("create", (file) => engine.changed(file.path, file instanceof TFolder)));
    this.registerEvent(this.app.vault.on("delete", (file) => engine.changed(file.path, file instanceof TFolder)));
    this.registerEvent(this.app.vault.on("rename", (file, old_path) => { void engine.renamed(old_path, file.path); }));
    this.registerEvent(this.app.workspace.on("editor-change", (_editor, info) => engine.changed(info.file?.path)));
    connection.on_settings = () => engine.invalidate();
    void engine.resume();
    this.registerInterval(window.setInterval(() => { void connection.check_connection(); }, 30000));
    this.registerDomEvent(window, "online", () => { void connection.check_connection(true); engine.changed(); void engine.resume(); });
    this.registerDomEvent(document, "visibilitychange", () => {
      if (!document.hidden) {
        void connection.check_connection(true);
        engine.changed();
        void engine.resume();
      }
    });
    void connection.check_connection(true);
  }


  onunload(): void {
    this.engine?.stop();
    this.connection?.stop();
  }
}
