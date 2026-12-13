// ./plugin/src/path_map.ts

import { DataAdapter } from "obsidian";

import { hash_bytes } from "./crypto";
import { null_record } from "./validation";



export function is_relative_path(path: string): boolean {
  return !path.includes("\\") && path.split("/").every(is_path_segment);
}


export function is_path_segment(value: string): boolean {
  if (!value || value === "." || value === "..") {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) < 32) {
      return false;
    }
  }

  return true;
}


function alias_name(name: string, suffix: string, file: boolean): string {
  const dot = file ? name.lastIndexOf(".") : -1;
  let extension = dot > 0 ? name.slice(dot) : "";
  let stem = Array.from(dot > 0 ? name.slice(0, dot) : name);
  const encoder = new TextEncoder();
  if (encoder.encode(suffix + extension).length > 255) {
    extension = "";
    stem = Array.from(name);
  }
  while (encoder.encode(stem.join("") + suffix + extension).length > 255) {
    stem.pop();
  }

  return stem.join("") + suffix + extension;
}


export class PathConflictError extends Error {}


export class PathMap {
  private adapter: DataAdapter;
  private save: (aliases: Record<string, string>) => Promise<void>;
  private aliases = null_record<string>();
  private reserved = new Set<string>();


  constructor(adapter: DataAdapter, save: (aliases: Record<string, string>) => Promise<void>) {
    this.adapter = adapter;
    this.save = save;
  }


  load(value: Record<string, string>): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid local file names");
    }

    const used = new Set<string>();
    for (const [logical, physical] of Object.entries(value)) {
      if (!is_relative_path(logical) || typeof physical !== "string" || !is_relative_path(physical) || used.has(physical)) {
        throw new Error("Invalid local file names");
      }

      used.add(physical);
    }
    this.aliases = null_record(value);
    this.reserved.clear();
  }


  reserve(paths: Iterable<string>): void {
    this.reserved.clear();
    for (const path of paths) {
      const parts = path.split("/");
      for (let index = 1; index <= parts.length; index++) {
        this.reserved.add(parts.slice(0, index).join("/"));
      }
    }
  }


  to_local(path: string): string {
    let match = "";
    for (const prefix of Object.keys(this.aliases)) {
      if ((path === prefix || path.startsWith(prefix + "/")) && prefix.length > match.length) {
        match = prefix;
      }
    }
    if (match) {
      return this.aliases[match] + path.slice(match.length);
    }

    return path;
  }


  to_remote(path: string): string {
    let logical = "";
    let physical = "";
    for (const [key, value] of Object.entries(this.aliases)) {
      if ((path === value || path.startsWith(value + "/")) && value.length > physical.length) {
        logical = key;
        physical = value;
      }
    }
    if (physical) {
      return logical + path.slice(physical.length);
    }

    return path;
  }


  owns(logical: string, physical: string): boolean {
    return this.to_local(logical) === physical && this.to_remote(physical) === logical;
  }


  async exact_exists(path: string): Promise<boolean> {
    let prefix = "";
    for (const part of path.split("/")) {
      const parent = prefix;
      prefix = prefix ? prefix + "/" + part : part;
      if (!await this.adapter.exists(prefix, true)) {
        if (!await this.adapter.exists(prefix)) {
          return false;
        }

        const entries = await this.adapter.list(parent);
        if (!entries.files.includes(prefix) && !entries.folders.includes(prefix)) {
          return false;
        }
      }
    }

    return true;
  }


  async prepare(path: string, folder = false): Promise<string> {
    if (!is_relative_path(path)) {
      throw new Error("Invalid file path");
    }

    const parts = path.split("/");
    let logical = "";
    let physical = "";
    for (let index = 0; index < parts.length; index++) {
      logical = logical ? logical + "/" + parts[index] : parts[index];
      const saved = this.aliases[logical];
      if (saved) {
        physical = saved;
        continue;
      }

      let candidate = physical ? physical + "/" + parts[index] : parts[index];
      const claimed = this.to_remote(candidate) !== logical;
      const case_conflict = await this.adapter.exists(candidate) && !await this.exact_exists(candidate);
      if (claimed || case_conflict) {
        const digest = await hash_bytes(new TextEncoder().encode(logical));
        const name = parts[index];
        let count = 1;
        while (true) {
          let suffix = " (case-" + digest.slice(0, 8);
          if (count > 1) {
            suffix += "-" + count;
          }
          suffix += ")";
          const alias = alias_name(name, suffix, !folder && index === parts.length - 1);
          candidate = physical ? physical + "/" + alias : alias;
          const parent = parts.slice(0, index).join("/");
          const expected = parent ? parent + "/" + alias : alias;
          const owner = this.to_remote(candidate);
          if (!await this.adapter.exists(candidate) && !this.reserved.has(owner) && owner === expected) {
            break;
          }
          count++;
        }
        const aliases = null_record(this.aliases);
        aliases[logical] = candidate;
        await this.save(aliases);
        this.aliases = aliases;
      }
      physical = candidate;
    }

    return physical;
  }


  async renamed(old_path: string, new_path: string): Promise<{ old_path: string; new_path: string }> {
    const old_logical = this.to_remote(old_path);
    const new_logical = this.to_remote(new_path);
    const aliases = null_record<string>();
    for (const [logical, physical] of Object.entries(this.aliases)) {
      if (physical === old_path || physical.startsWith(old_path + "/")) {
        const key = new_logical + logical.slice(old_logical.length);
        const value = new_path + physical.slice(old_path.length);
        if (key !== value) {
          aliases[key] = value;
        }
      } else {
        aliases[logical] = physical;
      }
    }
    await this.save(aliases);
    this.aliases = aliases;

    return { old_path: old_logical, new_path: new_logical };
  }
}
