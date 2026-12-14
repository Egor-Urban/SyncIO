// ./plugin/src/plugin_folders.ts

import type { DataAdapter } from "obsidian";

import { is_relative_path } from "./path_map";
import { is_community_plugin_id } from "./plugin_state";
import { as_record, is_list } from "./validation";

export const MAX_PLUGIN_SETTINGS_SIZE = 2 * 1024 * 1024;
const PATH_FIELD = /folder|director(?:y|ies)|paths?$|location|dirs?$/i;

type SettingsFile = { path: string; text: string };


export class PluginFolders {
  private readonly config_prefix: string;
  private readonly plugins_prefix: string;
  private folders = new Map<string, Set<string>>();

  constructor(private readonly adapter: DataAdapter, config_dir: string) {
    this.config_prefix = config_dir + "/";
    this.plugins_prefix = this.config_prefix + "plugins/";
  }


  private settings_owner(path: string): string | undefined {
    if (!path.startsWith(this.plugins_prefix) || !is_relative_path(path)) {
      return;
    }

    const [id, file, nested] = path.slice(this.plugins_prefix.length).split("/");
    if (nested === undefined && is_community_plugin_id(id) && /\.json$/i.test(file ?? "") &&
      !/^(?:manifest|package(?:-lock)?)\.json$/i.test(file)) {
      return id;
    }
  }


  is_settings(path: string): boolean {
    return this.settings_owner(path) !== undefined;
  }


  owners(path: string): Set<string> | undefined {
    let length = 0;
    let owners: Set<string> | undefined;
    for (const [folder, ids] of this.folders) {
      if (folder.length > length && (path === folder || path.startsWith(folder + "/"))) {
        length = folder.length;
        owners = ids;
      }
    }

    return owners;
  }


  has_descendant(path: string, selected: (id: string) => boolean): boolean {
    for (const [folder, ids] of this.folders) {
      if (folder.startsWith(path + "/") && [...ids].some(selected)) {
        return true;
      }
    }

    return false;
  }


  clear(): void {
    this.folders.clear();
  }


  async refresh(remote: Iterable<SettingsFile>, remote_paths: Iterable<string>): Promise<boolean> {
    const known_folders = new Set<string>();
    for (const path of remote_paths) {
      if (!path.startsWith(this.config_prefix) || path.startsWith(this.plugins_prefix)) {
        continue;
      }
      let end = path.lastIndexOf("/");
      while (end >= this.config_prefix.length) {
        known_folders.add(path.slice(0, end));
        end = path.lastIndexOf("/", end - 1);
      }
    }
    const candidates = new Map<string, Set<string>>();
    for (const file of [...await this.local_settings(), ...remote]) {
      const owner = this.settings_owner(file.path);
      if (!owner) {
        continue;
      }
      for (const folder of this.candidates_from(file.text)) {
        const owners = candidates.get(folder) ?? new Set<string>();
        owners.add(owner);
        candidates.set(folder, owners);
      }
    }
    const next = new Map<string, Set<string>>();
    for (const [folder, owners] of candidates) {
      if (known_folders.has(folder) || (await this.adapter.stat(folder))?.type === "folder") {
        next.set(folder, owners);
      }
    }
    const changed = next.size !== this.folders.size || [...next].some(([folder, owners]) => {
      const previous = this.folders.get(folder);
      return previous?.size !== owners.size || [...owners].some((id) => !previous.has(id));
    });
    this.folders = next;

    return changed;
  }


  private async local_settings(): Promise<SettingsFile[]> {
    const directory = this.plugins_prefix.slice(0, -1);
    if (!await this.adapter.exists(directory)) {
      return [];
    }
    const result: SettingsFile[] = [];
    for (const folder of (await this.adapter.list(directory)).folders) {
      if (!folder.startsWith(this.plugins_prefix) || !is_community_plugin_id(folder.slice(this.plugins_prefix.length))) {
        continue;
      }
      for (const path of (await this.adapter.list(folder)).files) {
        if (this.is_settings(path)) {
          const stat = await this.adapter.stat(path);
          if (stat?.type === "file" && stat.size <= MAX_PLUGIN_SETTINGS_SIZE) {
            result.push({ path, text: await this.adapter.read(path) });
          }
        }
      }
    }

    return result;
  }


  private candidates_from(text: string): Set<string> {
    const candidates = new Set<string>();
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return candidates;
    }
    const pending = [{ value, path_field: false }];
    while (pending.length) {
      const item = pending.pop()!;
      if (typeof item.value === "string") {
        const value = item.value.trim().replace(/^\.\//, "").replace(/\/+$/, "");
        const candidate = value.startsWith(this.config_prefix) ? value : item.path_field ? this.config_prefix + value : "";
        const relative = candidate.slice(this.config_prefix.length);
        if (relative && !candidate.includes(":") && !/^(?:plugins|themes|snippets)(?:\/|$)/i.test(relative) &&
          !relative.split("/").some((part) => [".git", ".trash"].includes(part.toLowerCase())) &&
          is_relative_path(candidate)) {
          candidates.add(candidate);
        }
      } else if (is_list(item.value)) {
        for (const value of item.value) {
          pending.push({ value, path_field: item.path_field });
        }
      } else {
        const object = as_record(item.value);
        if (object) {
          for (const [key, value] of Object.entries(object)) {
            pending.push({ value, path_field: PATH_FIELD.test(key) });
          }
        }
      }
    }

    return candidates;
  }
}
