// ./plugin/src/plugin_state.ts

import { Platform, requireApiVersion, type Vault } from "obsidian";

import { to_base64 } from "./crypto";
import { is_syncio_plugin } from "./sync_policy";
import { as_record, is_list } from "./validation";

const ENABLED = to_base64(new TextEncoder().encode("true"));
const DISABLED = to_base64(new TextEncoder().encode("false"));


export function is_community_plugin_id(id: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{0,254}$/i.test(id) && !is_syncio_plugin(id);
}


export class PluginState {
  private readonly config: string;
  private readonly prefix: string;

  constructor(private readonly vault: Vault) {
    this.config = vault.configDir + "/community-plugins.json";
    // Older SyncIO versions exclude this namespace from ordinary file sync.
    this.prefix = vault.configDir + "/plugins/syncio/enabled/";
  }


  path(id: string): string {
    return this.prefix + id + ".json";
  }


  id(path: string): string | undefined {
    if (path.startsWith(this.prefix) && path.endsWith(".json")) {
      const id = path.slice(this.prefix.length, -5);
      if (is_community_plugin_id(id)) {
        return id;
      }
    }
  }


  async read(id: string): Promise<{ data: string; mtime: number } | null> {
    const adapter = this.vault.adapter;
    const directory = this.vault.configDir + "/plugins/" + id;
    const manifest_path = directory + "/manifest.json";
    const manifest_stat = await adapter.stat(manifest_path);
    if (manifest_stat?.type !== "file" || !await adapter.exists(directory + "/main.js")) {
      return null;
    }

    const manifest = as_record(JSON.parse(await adapter.read(manifest_path)));
    if (manifest?.id !== id || Platform.isMobile && manifest.isDesktopOnly === true ||
      typeof manifest.minAppVersion === "string" && !requireApiVersion(manifest.minAppVersion)) {
      return null;
    }

    const config_stat = await adapter.stat(this.config);
    const enabled = config_stat ? this.read_enabled(await adapter.read(this.config)) : [];
    return { data: enabled.includes(id) ? ENABLED : DISABLED, mtime: config_stat?.mtime ?? manifest_stat.mtime };
  }


  async apply(id: string, before: string | null, data: string | null, can_write: () => boolean): Promise<boolean> {
    if (data !== ENABLED && data !== DISABLED) {
      throw new Error("Invalid synced plugin state");
    }
    const current = await this.read(id);
    if (!current || current.data !== before || !can_write()) {
      return false;
    }
    if (current.data === data) {
      return true;
    }

    const adapter = this.vault.adapter;
    if (!await adapter.exists(this.config)) {
      // SyncIO can only run after Obsidian has enabled it in this vault.
      // Wait for that list instead of replacing it with a partial one.
      return false;
    }
    let updated = false;
    await adapter.process(this.config, (text) => {
      const enabled = this.read_enabled(text);
      if (!can_write() || (enabled.includes(id) ? ENABLED : DISABLED) !== before) {
        return text;
      }

      const next = new Set(enabled);
      if (data === ENABLED) {
        next.add(id);
      } else {
        next.delete(id);
      }
      updated = true;
      return JSON.stringify([...next], null, 2) + "\n";
    });

    return updated;
  }


  private read_enabled(text: string): string[] {
    const ids: unknown = JSON.parse(text);
    if (!is_list(ids) || !ids.every((id) => typeof id === "string")) {
      throw new Error("Invalid enabled community plugins list");
    }

    return ids;
  }
}
