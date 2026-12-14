// ./plugin/src/vault_files.ts

import { MarkdownView, Plugin, TFile, type TAbstractFile } from "obsidian";

import { from_base64, to_base64 } from "./crypto";
import { is_relative_path, PathMap, PathConflictError } from "./path_map";
import { is_syncio_plugin } from "./sync_policy";
import { is_community_plugin_id, PluginState } from "./plugin_state";
import { PluginFolders } from "./plugin_folders";
import { FileState, FOLDER_DATA, MAX_FILE_SIZE, SyncPolicy } from "./sync_types";



export class FileChangedError extends Error {}


export class VaultFiles {
  private plugin: Plugin;
  private get_policy: () => SyncPolicy;
  readonly paths: PathMap;
  private can_write: (path: string) => boolean;
  private plugin_state: PluginState;
  readonly plugin_folders: PluginFolders;
  reads = new Map<string, { data: string; mtime: number; size: number }>();


  constructor(plugin: Plugin, get_policy: () => SyncPolicy, paths: PathMap, can_write = (_path: string) => true) {
    this.plugin = plugin;
    this.get_policy = get_policy;
    this.paths = paths;
    this.can_write = can_write;
    this.plugin_state = new PluginState(plugin.app.vault);
    this.plugin_folders = new PluginFolders(plugin.app.vault.adapter, plugin.app.vault.configDir);
  }


  allowed(path: string): boolean {
    if (!is_relative_path(path)) {
      return false;
    }

    const config_dir = this.plugin.app.vault.configDir;
    const plugin_id = this.plugin_state.id(path);
    if (plugin_id) {
      return this.plugin_selected(plugin_id);
    }
    const own_directory = this.plugin.manifest.dir ?? config_dir + "/plugins/" + this.plugin.manifest.id;
    const name = path.toLowerCase();
    if (name === own_directory.toLowerCase() || name.startsWith(own_directory.toLowerCase() + "/")) {
      return false;
    }
    if (path === config_dir || path === config_dir + "/plugins" || path === config_dir + "/themes") {
      return false;
    }
    if (!path.startsWith(config_dir + "/")) {
      return !path.split("/").some((part) => [".git", ".trash", ".DS_Store"].includes(part));
    }

    const relative = path.slice(config_dir.length + 1);
    if (relative === "workspace.json" || relative === "workspace-mobile.json" || relative.toLowerCase() === "community-plugins.json") {
      return false;
    }

    const parts = relative.split("/");
    if (parts[0] === "plugins") {
      if (parts[1] && is_syncio_plugin(parts[1])) {
        return false;
      }

      return this.plugin_selected(parts[1]);
    }
    if (parts[0] === "themes") {
      return this.get_policy().themes_enabled && this.get_policy().themes.includes(parts[1]);
    }
    const owners = this.plugin_folders.owners(path);
    if (owners) {
      return [...owners].some((id) => this.plugin_selected(id));
    }
    return this.get_policy().configs;
  }


  private plugin_selected(id: string): boolean {
    const policy = this.get_policy();
    return policy.plugins_enabled && policy.plugins.includes(id);
  }


  is_plugin_state(path: string): boolean {
    return this.plugin_state.id(path) !== undefined;
  }


  plugin_states(): string[] {
    const policy = this.get_policy();
    return policy.plugins_enabled ? policy.plugins.filter(is_community_plugin_id).map((id) => this.plugin_state.path(id)) : [];
  }


  private async check_write_path(path: string): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    let prefix = "";
    for (const part of path.split("/")) {
      prefix = prefix ? prefix + "/" + part : part;
      if (!await adapter.exists(prefix)) {
        return;
      }
      if (!await this.paths.exact_exists(prefix)) {
        throw new PathConflictError("File name case conflict: " + prefix);
      }
    }
  }


  private async read_bytes(path: string): Promise<Uint8Array<ArrayBuffer>> {
    try {
      const vault = this.plugin.app.vault;
      if (!await this.paths.exact_exists(path)) {
        throw new FileChangedError("File changed");
      }

      const file = vault.getAbstractFileByPath(path);
      if (file instanceof TFile && file.path === path) {
        return new Uint8Array(await vault.readBinary(file));
      }

      return new Uint8Array(await vault.adapter.readBinary(path));
    } catch (error) {
      if (!await this.plugin.app.vault.adapter.exists(path)) {
        throw new FileChangedError("File changed");
      }
      throw error;
    }
  }


  async read_local(path: string, fresh = false): Promise<{ data: string; mtime: number } | null> {
    const plugin_id = this.plugin_state.id(path);
    if (plugin_id) {
      return this.plugin_selected(plugin_id) ? this.plugin_state.read(plugin_id) : null;
    }
    const logical = path;
    path = this.paths.to_local(logical);
    const adapter = this.plugin.app.vault.adapter;
    if (!this.paths.owns(logical, path) || !await this.paths.exact_exists(path)) {
      this.reads.delete(path);

      return null;
    }

    const stat = await adapter.stat(path);
    if (!stat) {
      this.reads.delete(path);

      return null;
    }
    if (stat.type === "folder") {
      return { data: FOLDER_DATA, mtime: stat.mtime };
    }
    if (stat.size > MAX_FILE_SIZE) {
      throw new PathConflictError("File is too large to sync (max 256 MB): " + path);
    }

    const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
    if (view?.file?.path === path) {
      const text = view.editor.getValue();
      const data = to_base64(new TextEncoder().encode(text));
      const disk = to_base64(await this.read_bytes(path));
      if (disk !== data) {
        await view.save();
        const saved = to_base64(await this.read_bytes(path));
        if (saved !== data) {
          throw new FileChangedError("Note changed");
        }
      }
      if (view.editor.getValue() !== text || !this.paths.owns(logical, path) || !await this.paths.exact_exists(path)) {
        throw new FileChangedError("Note changed");
      }

      const saved_stat = await adapter.stat(path);

      return { data, mtime: saved_stat?.mtime ?? stat.mtime };
    }

    const cached = this.reads.get(path);
    if (!fresh && cached?.mtime === stat.mtime && cached.size === stat.size) {
      if (!this.paths.owns(logical, path) || !await this.paths.exact_exists(path)) {
        throw new FileChangedError("File changed");
      }

      return cached;
    }

    const bytes = await this.read_bytes(path);
    const after = await adapter.stat(path);
    if (!this.paths.owns(logical, path) || !await this.paths.exact_exists(path) || !after || after.type !== "file" || after.mtime !== stat.mtime || after.size !== stat.size || typeof stat.size === "number" && stat.size !== bytes.length) {
      throw new FileChangedError("File changed");
    }

    const result = { data: to_base64(bytes), mtime: stat.mtime, size: stat.size };
    this.reads.set(path, result);

    return result;
  }


  async scan(directory = ""): Promise<string[]> {
    const result: string[] = [];
    const adapter = this.plugin.app.vault.adapter;
    const visit = async (directory: string): Promise<void> => {
      const entries = await adapter.list(directory);
      for (const file of entries.files) {
        const logical = this.paths.to_remote(file);
        if (this.allowed(logical)) {
          result.push(logical);
        }
      }
      for (const folder of entries.folders) {
        const config_dir = this.plugin.app.vault.configDir;
        const logical = this.paths.to_remote(folder);
        const config_root = logical === config_dir || logical === config_dir + "/plugins" || logical === config_dir + "/themes";
        if (config_root || this.allowed(logical) || this.allowed(logical + "/file") ||
          this.plugin_folders.has_descendant(logical, (id) => this.plugin_selected(id))) {
          if (!config_root && this.allowed(logical)) {
            result.push(logical);
          }
          await visit(folder);
        }
      }
    };
    await visit(directory);

    return result;
  }


  async apply_local(path: string, before: string | null, state: FileState): Promise<boolean> {
    if (!this.allowed(path)) {
      throw new Error("Invalid local path");
    }
    const plugin_id = this.plugin_state.id(path);
    if (plugin_id) {
      return this.plugin_state.apply(plugin_id, before, state.data, () => this.allowed(path) && this.can_write(path));
    }

    const logical = path;
    if (!this.can_write(logical)) {
      return false;
    }
    const current = await this.read_local(logical, true);
    if ((current?.data ?? null) !== before) {
      return false;
    }

    if (state.data === null) {
      path = this.paths.to_local(logical);
    } else {
      path = await this.paths.prepare(logical, state.data === FOLDER_DATA);
      const target = await this.read_local(logical, true);
      if ((target?.data ?? null) !== before) {
        return false;
      }
    }
    if (!this.can_write(logical) || !this.paths.owns(logical, path)) {
      return false;
    }

    this.reads.delete(path);
    const vault = this.plugin.app.vault;
    const entry = vault.getAbstractFileByPath(path);
    const file = entry instanceof TFile && entry.path === path ? entry : null;
    if (state.data === null) {
      if (current === null) {
        return true;
      }
      if (!await this.paths.exact_exists(path)) {
        return false;
      }
      const latest = await this.read_local(logical, true);
      if (!this.can_write(logical) || (latest?.data ?? null) !== before) {
        return false;
      }

      if (current.data === FOLDER_DATA) {
        await this.remove_folder(path, logical);
      } else {
        await this.trash_path(path, file);
      }

      return true;
    }

    let replaced = false;
    if (current?.data === FOLDER_DATA && state.data !== FOLDER_DATA) {
      await this.remove_folder(path, logical);
      replaced = true;
    } else if (current && current.data !== FOLDER_DATA && state.data === FOLDER_DATA) {
      await this.trash_path(path, file);
      replaced = true;
    }

    await this.check_write_path(path);
    if (!this.can_write(logical)) {
      return false;
    }
    const parent = path.split("/").slice(0, -1).join("/");
    if (parent) {
      const parts = parent.split("/");
      for (let index = 1; index <= parts.length; index++) {
        const directory = parts.slice(0, index).join("/");
        await this.check_write_path(directory);
        if (!await vault.adapter.exists(directory)) {
          if (!this.can_write(logical)) {
            return false;
          }
          await vault.adapter.mkdir(directory);
        }
      }
    }

    await this.check_write_path(path);
    if (!this.can_write(logical)) {
      return false;
    }
    if (state.data === FOLDER_DATA) {
      if (!await vault.adapter.exists(path)) {
        if (!this.can_write(logical)) {
          return false;
        }
        if (path.startsWith(vault.configDir + "/")) {
          await vault.adapter.mkdir(path);
        } else {
          await vault.createFolder(path);
        }
      }

      return (await this.read_local(logical, true))?.data === FOLDER_DATA;
    }

    const bytes = from_base64(state.data);
    const view = this.plugin.app.workspace.getActiveViewOfType(MarkdownView);
    if (!state.header.binary && view?.file?.path === path) {
      const old_text = new TextDecoder().decode(from_base64(before ?? ""));
      if (view.editor.getValue() !== old_text) {
        return false;
      }

      const text = new TextDecoder().decode(bytes);
      const prefix_limit = Math.min(old_text.length, text.length);
      let prefix = 0;
      while (prefix < prefix_limit && old_text[prefix] === text[prefix]) {
        prefix++;
      }
      let suffix = 0;
      while (suffix < old_text.length - prefix && suffix < text.length - prefix && old_text[old_text.length - 1 - suffix] === text[text.length - 1 - suffix]) {
        suffix++;
      }
      view.editor.replaceRange(text.slice(prefix, text.length - suffix), view.editor.offsetToPos(prefix), view.editor.offsetToPos(old_text.length - suffix));
      await view.save();
      const saved = to_base64(await this.read_bytes(path));
      if (view.editor.getValue() !== text || saved !== state.data) {
        return false;
      }
    } else if (!state.header.binary && current !== null && !replaced) {
      const changed = new Error("File changed");
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const update = (value: string) => {
        if (!this.can_write(logical) || !this.paths.owns(logical, path) || to_base64(new TextEncoder().encode(value)) !== before) {
          throw changed;
        }

        return text;
      };
      try {
        if (file instanceof TFile) {
          await vault.process(file, update);
        } else {
          await vault.adapter.process(path, update);
        }
      } catch (error) {
        if (error === changed) {
          return false;
        }
        throw error;
      }
    } else {
      const latest = await this.read_local(logical, true);
      if ((latest?.data ?? null) !== (replaced ? null : before)) {
        return false;
      }

      await this.check_write_path(path);
      if (!this.can_write(logical) || !this.paths.owns(logical, path)) {
        return false;
      }

      const options = { mtime: state.header.mtime };
      if (file instanceof TFile && !replaced) {
        await vault.modifyBinary(file, bytes.buffer, options);
      } else if ((current === null || replaced) && !path.startsWith(vault.configDir + "/")) {
        await vault.createBinary(path, bytes.buffer, options);
      } else {
        await vault.adapter.writeBinary(path, bytes.buffer, options);
      }
    }

    this.reads.delete(path);

    return true;
  }


  private async remove_folder(path: string, logical: string): Promise<void> {
    const vault = this.plugin.app.vault;
    const entries = await vault.adapter.list(path);
    if (entries.files.length || entries.folders.length) {
      throw new PathConflictError("Folder is not empty: " + path);
    }
    if (!await this.paths.exact_exists(path) || !this.can_write(logical)) {
      throw new FileChangedError("Folder changed");
    }

    const folder = vault.getFolderByPath(path);
    await this.trash_path(path, folder?.path === path ? folder : null);
  }


  private async trash_path(path: string, entry: TAbstractFile | null): Promise<void> {
    const { vault, fileManager } = this.plugin.app;
    if (entry) {
      const removed = await fileManager.trashFile(entry);
      if (!removed && await vault.adapter.exists(path)) {
        throw new FileChangedError("Unable to move file or folder to trash");
      }
    } else {
      await vault.adapter.trashLocal(path);
    }
  }
}
