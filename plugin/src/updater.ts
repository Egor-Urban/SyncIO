// ./plugin/src/updater.ts

import { apiVersion, Notice, Plugin } from "obsidian";

import { Connection } from "./connection";
import { from_base64 } from "./crypto";
import { UPDATE_KEY } from "./update_key";



function compare_versions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) {
      return difference;
    }
  }

  return 0;
}


export class Updater {
  private plugin: Plugin;
  private connection: Connection;
  private installed = false;


  constructor(plugin: Plugin, connection: Connection) {
    this.plugin = plugin;
    this.connection = connection;
  }


  async recover(): Promise<void> {
    const adapter = this.plugin.app.vault.adapter;
    const directory = this.plugin.manifest.dir!;
    const journal = directory + "/update_backup.json";
    if (await adapter.exists(journal)) {
      const source = await adapter.read(journal);
      let files: Record<string, string | null>;
      try {
        files = JSON.parse(source);
        if (!files || typeof files["main.js"] !== "string" || !files["main.js"] || typeof files["manifest.json"] !== "string" || files["styles.css"] !== null && typeof files["styles.css"] !== "string") {
          throw new Error("Invalid update backup");
        }

        const manifest = JSON.parse(files["manifest.json"]);
        if (manifest.id !== this.plugin.manifest.id) {
          throw new Error("Invalid update backup");
        }
      } catch {
        await adapter.write(directory + "/update_backup.invalid.json", source);
        await adapter.remove(journal);
        new Notice("SyncIO update backup is not valid. Current plugin files were kept.");

        return;
      }
      for (const name of ["main.js", "manifest.json", "styles.css", "LICENSE"]) {
        if (typeof files[name] === "string") {
          await adapter.write(directory + "/" + name, files[name]!);
        } else if (name !== "LICENSE" && files[name] === null && await adapter.exists(directory + "/" + name)) {
          await adapter.remove(directory + "/" + name);
        }
      }
      await adapter.remove(journal);
      new Notice("SyncIO update was stopped. The old version is back. Restart Obsidian.");
    }
  }


  async check(): Promise<void> {
    if (this.installed || !UPDATE_KEY || !this.plugin.manifest.dir) {
      return;
    }

    const response = await this.connection.request("GET", "/release");
    if (response.status !== 200) {
      return;
    }

    const payload = from_base64(response.json.payload);
    const key = await crypto.subtle.importKey("spki", from_base64(UPDATE_KEY), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, from_base64(response.json.signature), payload);
    if (!valid) {
      throw new Error("Update signature check failed");
    }

    const files = JSON.parse(new TextDecoder().decode(payload)).files as Record<string, string>;
    const manifest = JSON.parse(files["manifest.json"]);
    if (manifest.id !== this.plugin.manifest.id || !/^\d+\.\d+\.\d+$/.test(manifest.version) || compare_versions(manifest.version, this.plugin.manifest.version) <= 0) {
      return;
    }
    if (!/^\d+\.\d+\.\d+$/.test(manifest.minAppVersion) || compare_versions(apiVersion, manifest.minAppVersion) < 0 || !files["main.js"]) {
      throw new Error("Update needs a newer Obsidian version");
    }

    const adapter = this.plugin.app.vault.adapter;
    const directory = this.plugin.manifest.dir;
    const backup: Record<string, string | null> = {};
    for (const name of ["main.js", "manifest.json", "styles.css", "LICENSE"]) {
      backup[name] = await adapter.exists(directory + "/" + name) ? await adapter.read(directory + "/" + name) : null;
    }
    await adapter.write(directory + "/update_backup.json", JSON.stringify(backup));
    try {
      for (const name of ["main.js", "styles.css", "LICENSE", "manifest.json"]) {
        if (typeof files[name] === "string") {
          await adapter.write(directory + "/" + name, files[name]);
        } else if (name === "styles.css" && await adapter.exists(directory + "/" + name)) {
          await adapter.remove(directory + "/" + name);
        }
      }
      await adapter.write(directory + "/previous_release.json", JSON.stringify(backup));
      await adapter.remove(directory + "/update_backup.json");
      this.installed = true;
      new Notice("SyncIO update is ready. Restart Obsidian to use it.");
    } catch (error) {
      await this.recover();
      throw error;
    }
  }
}
