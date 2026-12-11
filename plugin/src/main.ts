// ./plugin/src/main.ts

/*
 * Version: 0.1.0
 * Project: SyncIO
 * License: Not specified
 * Developer: Egor Urban
 */

import { App, Plugin, PluginSettingTab } from "obsidian";



export default class SyncIOPlugin extends Plugin {
  onload(): void {
    this.addSettingTab(new SyncIOSettingTab(this.app, this));
  }
}


class SyncIOSettingTab extends PluginSettingTab {
  constructor(app: App, plugin: SyncIOPlugin) {
    super(app, plugin);
  }


  display(): void {
    this.containerEl.empty();
  }
}
