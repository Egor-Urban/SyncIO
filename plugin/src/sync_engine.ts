// ./plugin/src/sync_engine.ts

import { Notice, Plugin } from "obsidian";

import { Connection } from "./connection";
import { decode_text, from_base64, hash_bytes, to_base64, VaultCrypto } from "./crypto";
import { FileCodec } from "./file_codec";
import { PathMap, PathConflictError } from "./path_map";
import { FileChangedError, VaultFiles } from "./vault_files";
import { Updater } from "./updater";
import { LocalStore } from "./local_store";
import { FileObject, FileState, SlotInfo, SyncPolicy } from "./sync_types";
import { encryption_key_id, read_encryption_key } from "./secret_store";
import { ask_key } from "./key_modal";
import { read_policy } from "./sync_policy";
import { merge_text } from "./text_patch";

const DEFAULT_POLICY: SyncPolicy = { plugins: [], themes: [], configs: false, plugins_enabled: false, themes_enabled: false };



export class SyncEngine {
  policy: SyncPolicy = { ...DEFAULT_POLICY };
  info: SlotInfo | null = null;
  status = "Ready to set up";
  on_status: (() => void) | null = null;
  on_policy: (() => void) | null = null;
  on_info: (() => void) | null = null;
  private plugin: Plugin;
  private connection: Connection;
  private store = new LocalStore();
  private cipher = new VaultCrypto();
  private running = false;
  private busy = false;
  private namespace = "";
  private connection_version = -1;
  private baselines: Record<string, FileState> = Object.create(null);
  private heads: Record<string, string> = Object.create(null);
  private cursor = 0;
  private settings_revision = 0;
  private socket: WebSocket | null = null;
  private debounce: number | null = null;
  private dirty = false;
  private stopped = false;
  private resuming = false;
  private mode_changed = false;
  private key_dismissed = false;
  private cancel_key: (() => void) | null = null;
  private updater: Updater;
  private update_at = 0;
  private verify_at = 0;
  private renames: { old_path: string; new_path: string; mtime?: number }[] = [];
  private files: VaultFiles;
  private paths: PathMap;
  private codec: FileCodec;
  private edits: Record<string, { data: string | null; mtime: number }> = Object.create(null);


  constructor(plugin: Plugin, connection: Connection) {
    this.plugin = plugin;
    this.connection = connection;
    this.updater = new Updater(plugin, connection);
    this.paths = new PathMap(plugin.app.vault.adapter, (aliases) => this.store.set("aliases", aliases));
    this.files = new VaultFiles(plugin, () => this.policy, this.paths);
    this.codec = new FileCodec(connection, this.store, this.cipher);
  }


  set_status(value: string): void {
    this.status = value;
    this.on_status?.();
  }


  async request(method: string, path: string, data?: unknown) {
    return this.connection.request(method, path, data, this.connection_version);
  }


  async refresh_info(): Promise<void> {
    if (this.busy || this.resuming) {
      return;
    }

    this.key_dismissed = false;
    this.resuming = true;
    try {
      await this.prepare();
    } finally {
      this.resuming = false;
    }
    if (this.info?.encryption && !this.running && !this.key_dismissed) {
      void this.resume();
    }
  }


  private async prepare(): Promise<void> {
    const previous_info = JSON.stringify(this.info);
    const version = this.connection.get_version();
    const name = this.plugin.app.vault.getName();
    const namespace = await hash_bytes(new TextEncoder().encode(this.connection.base_url() + "/" + this.connection.secret + "/" + name));
    if (namespace !== this.namespace) {
      this.running = false;
      this.socket?.close();
      this.files.reads.clear();
      this.store.close();
      this.namespace = namespace;
      this.mode_changed = false;
      this.key_dismissed = false;
      await this.store.open(namespace);
      this.paths.load(await this.store.get("aliases") ?? Object.create(null));
      this.baselines = Object.assign(Object.create(null), await this.store.get("baselines") ?? {});
      this.heads = Object.assign(Object.create(null), await this.store.get("heads") ?? {});
      this.cursor = await this.store.get("cursor") ?? 0;
      this.settings_revision = 0;
      this.edits = Object.assign(Object.create(null), await this.store.get("edits") ?? {});
      this.renames = await this.store.get("renames") ?? [];
      const local = await this.plugin.loadData();
      this.policy = read_policy(await this.store.get("policy") ?? local?.draft_policy ?? DEFAULT_POLICY);
    }
    const trusted = await this.store.get<SlotInfo>("identity");
    this.info = trusted ?? null;
    this.connection_version = version;
    const response = await this.connection.request("GET", "/session", undefined, version);
    if (response.status !== 200) {
      throw new Error("Unable to connect");
    }

    const info = response.json as SlotInfo;
    if (info.initialized && info.vault_name !== name) {
      throw new Error("Open the vault named " + info.vault_name);
    }
    if (!Number.isInteger(info.epoch ?? 0) || (info.epoch ?? 0) < 0) {
      throw new Error("Invalid vault mode");
    }
    if (trusted && (trusted.initialized !== info.initialized || trusted.vault_name !== info.vault_name || trusted.encryption !== info.encryption || trusted.crypto?.salt !== info.crypto?.salt || trusted.crypto?.check !== info.crypto?.check || (trusted.epoch ?? 0) !== (info.epoch ?? 0))) {
      const upgrade = trusted.initialized && info.initialized && trusted.vault_name === info.vault_name && !trusted.encryption && info.encryption && info.crypto && (info.epoch ?? 0) === (trusted.epoch ?? 0) + 1;
      if (!upgrade) {
        throw new Error("Server vault settings changed. Sync was stopped.");
      }

      this.mode_changed = true;
      this.running = false;
      this.socket?.close();
      this.set_status("Encryption key is needed");
    }
    if (version !== this.connection.get_version()) {
      throw new Error("Connection settings changed");
    }

    this.info = info;
    if (JSON.stringify(info) !== previous_info) {
      this.on_info?.();
    }
  }


  async start(encryption: boolean, password: string, automatic = false): Promise<void> {
    if (this.running || this.busy || this.stopped || this.resuming) {
      return;
    }

    if (automatic && this.key_dismissed) {
      return;
    }

    this.key_dismissed = false;
    this.busy = true;
    this.running = false;
    this.socket?.close();
    try {
      await this.prepare();
      if (this.stopped) {
        return;
      }

      let encryption_key = password || read_encryption_key(this.plugin.app, this.namespace);
      const use_encryption = this.info!.initialized ? this.info!.encryption : encryption;
      this.cipher = new VaultCrypto();
      if (!this.info!.initialized || this.info!.encryption && !this.info!.crypto) {
        let crypto_data = null;
        if (use_encryption) {
          if (!encryption_key) {
            const entered = await this.get_key(true, async () => {});
            if (entered === null) {
              this.key_dismissed = true;

              return;
            }

            encryption_key = entered;
          }

          crypto_data = await this.cipher.setup(encryption_key);
        }

        const settings = { policy: await this.cipher.pack(JSON.stringify(this.policy), "sync-policy-v1") };
        const body = { vault_name: this.plugin.app.vault.getName(), encryption: use_encryption, crypto: crypto_data, settings };
        const response = await this.request("POST", "/initialize", body);
        if (response.status !== 200) {
          throw new Error("Unable to set up the vault");
        }

        this.info = response.json;
      }

      this.cipher = new VaultCrypto();
      this.codec = new FileCodec(this.connection, this.store, this.cipher, this.info!.epoch ?? 0);
      if (this.info!.encryption) {
        const data = this.info!.crypto;
        if (!data) {
          throw new Error("Encryption key data is missing");
        }
        if (encryption_key) {
          try {
            await this.cipher.verify(encryption_key, data);
          } catch {
            encryption_key = "";
          }
        }
        if (!encryption_key) {
          this.set_status("Encryption key is needed");
          const entered = await this.get_key(false, (key) => this.cipher.verify(key, data));
          if (entered === null) {
            this.key_dismissed = true;
            this.set_status("Enter the encryption key to sync");

            return;
          }

          encryption_key = entered;
        }

        this.plugin.app.secretStorage.setSecret(encryption_key_id(this.namespace), encryption_key);
      }
      if (this.mode_changed) {
        await this.reset_mode(this.info!);
      }

      if (this.stopped) {
        return;
      }

      await this.store.set("identity", this.info);
      await this.store.set("started", true);
      if (this.stopped) {
        return;
      }

      this.running = true;
      this.set_status("Sync started");
    } catch (error) {
      this.set_status(error instanceof Error ? error.message : "Unable to start sync");
    } finally {
      this.busy = false;
      if (this.stopped) {
        this.store.close();
      }
    }
    if (this.running) {
      await this.tick();
    }
  }


  async resume(): Promise<void> {
    if (this.busy || this.running || this.stopped || this.resuming || this.key_dismissed) {
      return;
    }

    this.resuming = true;
    try {
      await this.prepare();
      if (await this.store.get("started") || this.info!.encryption) {
        const key = read_encryption_key(this.plugin.app, this.namespace);
        this.resuming = false;
        await this.start(this.info!.encryption, key, true);
      } else {
        this.set_status("Ready to start");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Waiting for connection";
      const blocked = this.mode_changed || this.connection_version !== this.connection.get_version() || message.startsWith("Server vault settings changed") || message.startsWith("Open the vault named") || message.startsWith("Server change log was reset") || message === "Connection settings changed";
      if (!blocked && this.namespace && this.info && await this.store.get("started")) {
        try {
          this.cipher = new VaultCrypto();
          this.codec = new FileCodec(this.connection, this.store, this.cipher, this.info!.epoch ?? 0);
          if (this.info.encryption) {
            const key = read_encryption_key(this.plugin.app, this.namespace);
            if (!key || !this.info.crypto) {
              throw new Error("Enter the encryption key");
            }

            await this.cipher.verify(key, this.info.crypto);
          }
          if (!this.stopped) {
            this.running = true;
            await this.tick();
          }
        } catch {
          this.set_status("Enter the encryption key");
        }
      } else {
        this.set_status(message);
      }
    } finally {
      this.resuming = false;
    }
  }


  private async get_key(confirm: boolean, check: (key: string) => Promise<void>): Promise<string | null> {
    if (this.stopped) {
      return null;
    }

    try {
      return await ask_key(this.plugin.app, confirm, check, (close) => { this.cancel_key = close; });
    } finally {
      this.cancel_key = null;
    }
  }


  private async reset_mode(info: SlotInfo): Promise<void> {
    const baselines = Object.create(null);
    const heads = Object.create(null);
    const edits = Object.create(null);
    await this.store.set_many({ identity: info, baselines, heads, edits, cursor: 0, pending: null, renames: [], started: true });
    this.baselines = baselines;
    this.heads = heads;
    this.edits = edits;
    this.cursor = 0;
    this.renames = [];
    this.settings_revision = 0;
    this.mode_changed = false;
    this.files.reads.clear();
  }


  async enable_encryption(password: string): Promise<void> {
    if (this.busy || this.resuming || this.stopped) {
      throw new Error("Sync is busy. Try again.");
    }

    const was_running = this.running;
    let enabled = false;
    this.busy = true;
    this.running = false;
    this.socket?.close();
    try {
      await this.prepare();
      if (!this.info?.initialized || this.info.encryption) {
        throw new Error("Check the vault settings first");
      }
      const current = await this.request("GET", "/settings");
      if (current.status !== 200 || !Number.isInteger(current.json.revision)) {
        throw new Error("Unable to read sync settings");
      }
      if (current.json.data) {
        const plain = await new VaultCrypto().unpack(current.json.data.policy, "sync-policy-v1");
        this.policy = read_policy(JSON.parse(plain));
      }
      const settings_revision = current.json.revision;
      if ((await this.files.scan()).length > 0) {
        throw new Error("Remove all synced files from this device first");
      }

      let key = password;
      if (!key) {
        const entered = await this.get_key(true, async () => {});
        if (entered === null) {
          return;
        }

        key = entered;
      }
      const cipher = new VaultCrypto();
      const data = await cipher.setup(key);
      const settings = { policy: await cipher.pack(JSON.stringify(this.policy), "sync-policy-v1") };
      this.plugin.app.secretStorage.setSecret(encryption_key_id(this.namespace), key);
      if ((await this.files.scan()).length > 0) {
        throw new Error("Remove all synced files from this device first");
      }

      const epoch = this.info.epoch ?? 0;
      const response = await this.request("POST", "/encryption", { epoch, crypto: data, settings, settings_revision });
      if (response.status === 404) {
        throw new Error("Update the server to enable encryption");
      }
      if (response.status !== 200) {
        throw new Error("Server vault is not empty or its settings changed");
      }

      const info = response.json as SlotInfo;
      if (!info.encryption || info.epoch !== epoch + 1 || info.vault_name !== this.info.vault_name || !info.crypto) {
        throw new Error("Vault settings changed");
      }

      this.info = info;
      await cipher.verify(key, this.info!.crypto!);
      this.cipher = cipher;
      this.codec = new FileCodec(this.connection, this.store, cipher, this.info!.epoch ?? 0);
      await this.reset_mode(this.info!);
      enabled = true;
      this.running = true;
      this.set_status("Encryption is on");
      this.on_info?.();
    } finally {
      this.busy = false;
      if (this.stopped) {
        this.running = false;
        this.store.close();
      } else if (!enabled && !this.mode_changed) {
        this.running = was_running;
      }
      if (this.running) {
        this.changed();
      } else if (this.mode_changed && !this.key_dismissed) {
        void this.resume();
      }
    }
    if (enabled) {
      await this.tick();
    }
  }


  is_running(): boolean {
    return this.running;
  }


  invalidate(): void {
    this.running = false;
    this.socket?.close();
    this.cancel_key?.();
    this.set_status("Connection settings changed");
  }


  stop(): void {
    this.stopped = true;
    this.cancel_key?.();
    this.on_status = null;
    this.on_policy = null;
    this.on_info = null;
    this.running = false;
    this.socket?.close();
    if (this.debounce !== null) {
      window.clearTimeout(this.debounce);
    }
    if (!this.busy) {
      this.store.close();
    }
  }


  changed(path?: string): void {
    this.dirty = true;
    if (path) {
      this.files.reads.delete(path);
    } else {
      this.files.reads.clear();
    }
    if (this.debounce !== null) {
      window.clearTimeout(this.debounce);
    }

    this.debounce = window.setTimeout(() => { void this.tick(); }, 500);
  }


  async renamed(old_path: string, new_path: string): Promise<void> {
    if (!this.namespace) {
      return;
    }

    const renamed = await this.paths.renamed(old_path, new_path);
    old_path = renamed.old_path;
    new_path = renamed.new_path;
    const paths = Object.keys(this.baselines);
    for (const path of paths) {
      if (path === old_path || path.startsWith(old_path + "/")) {
        this.renames.push({ old_path: path, new_path: new_path + path.slice(old_path.length), mtime: Date.now() });
      }
    }
    await this.store.set("renames", this.renames);
    this.changed();
  }



  async record_local(): Promise<void> {
    const paths = new Set([...await this.files.scan(), ...Object.keys(this.baselines)]);
    for (const path of paths) {
      if (!this.files.allowed(path)) {
        continue;
      }

      const previous = this.edits[path];
      let local;
      try {
        local = await this.files.read_local(path);
      } catch (error) {
        if (error instanceof FileChangedError) {
          this.dirty = true;
          continue;
        }
        throw error;
      }
      if (this.edits[path] !== previous) {
        continue;
      }

      const data = local?.data ?? null;
      if (data === (this.baselines[path]?.data ?? null)) {
        delete this.edits[path];
      } else if (this.edits[path]?.data !== data) {
        this.edits[path] = { data, mtime: local?.mtime ?? Date.now() };
      }
    }
    await this.store.set("edits", this.edits);
  }



  async load_policy(): Promise<void> {
    const response = await this.request("GET", "/settings");
    if (response.status !== 200) {
      throw new Error("Unable to read sync settings");
    }

    const revision = response.json.revision;
    if (!Number.isInteger(revision) || revision < 0) {
      throw new Error("Invalid settings revision");
    }
    if (response.json.data) {
      const policy = read_policy(JSON.parse(await this.cipher.unpack(response.json.data.policy, "sync-policy-v1")));
      if (revision < this.settings_revision) {
        return;
      }

      this.settings_revision = revision;
      if (JSON.stringify(this.policy) !== JSON.stringify(policy)) {
        this.policy = policy;
        await this.store.set("policy", policy);
        this.on_policy?.();
      }
    } else if (revision >= this.settings_revision) {
      this.settings_revision = revision;
      await this.save_policy(this.policy);
    }
  }


  async save_policy(policy: SyncPolicy): Promise<void> {
    policy = read_policy(policy);
    if (!this.running) {
      if (this.info?.initialized) {
        throw new Error("Start sync first");
      }

      await this.connection.save_local({ draft_policy: policy });
      this.policy = policy;
      this.on_policy?.();

      return;
    }

    const revision = this.settings_revision;
    const data = { policy: await this.cipher.pack(JSON.stringify(policy), "sync-policy-v1") };
    const response = await this.request("PUT", "/settings", { revision, data, epoch: this.info?.epoch ?? 0 });
    if (response.status !== 200) {
      throw new Error("Sync settings changed. Try again.");
    }

    this.settings_revision = response.json.revision;
    this.policy = policy;
    await this.store.set("policy", policy);
    this.changed();
  }


  async upload(path: string, base: FileState | undefined, data: string | null, mtime: number, source = data): Promise<FileState> {
    const item = await this.codec.make_object(path, base, data, mtime);
    item.source = source;
    await this.store.set("pending", { items: [item] });
    if (!await this.send_pending()) {
      throw new Error("Sync settings changed");
    }

    return item.state;
  }


  async send_pending(): Promise<boolean> {
    const pending = await this.store.get<{ items: { object: FileObject; state: FileState; source: string | null }[] }>("pending");
    if (!pending) {
      return true;
    }

    if (pending.items.some((item) => !this.files.allowed(item.state.header.path))) {
      await this.store.set("pending", null);

      return false;
    }

    const response = await this.request("POST", "/batch", pending.items.map((item) => item.object));
    if (response.status === 409) {
      await this.store.set("pending", null);
      throw new Error("File changed");
    }
    if (response.status !== 200) {
      throw new Error("Unable to upload file");
    }

    for (const item of pending.items) {
      if (item.source === item.state.data) {
        this.baselines[item.state.header.path] = item.state;
      }
    }
    await this.store.set("baselines", this.baselines);
    await this.store.set("pending", null);

    return true;
  }


  async sync_renames(remote: Record<string, FileState>): Promise<void> {
    while (this.renames.length) {
      const rename = this.renames[0];
      const before = remote[rename.old_path];
      const after = remote[rename.new_path];
      let local;
      try {
        local = await this.files.read_local(rename.new_path);
      } catch (error) {
        if (error instanceof FileChangedError) {
          this.dirty = true;

          return;
        }
        throw error;
      }
      if (this.files.allowed(rename.old_path) && this.files.allowed(rename.new_path) && before?.revision === this.baselines[rename.old_path]?.revision && before?.data !== null && local && !await this.files.read_local(rename.old_path) && after?.data == null) {
        const mtime = Math.max(rename.mtime ?? local.mtime, local.mtime);
        const deleted = await this.codec.make_object(rename.old_path, before, null, mtime);
        const created = await this.codec.make_object(rename.new_path, after, local.data, mtime);
        await this.store.set("pending", { items: [deleted, created] });
        if (!await this.send_pending()) {
          throw new Error("Sync settings changed");
        }

        remote[rename.old_path] = deleted.state;
        remote[rename.new_path] = created.state;
        this.baselines[rename.old_path] = deleted.state;
        this.baselines[rename.new_path] = created.state;
        await this.store.set("baselines", this.baselines);
      }
      this.renames.shift();
      await this.store.set("renames", this.renames);
    }
  }


  async sync_path(path: string, remote: FileState | undefined): Promise<void> {
    if (!this.files.allowed(path)) {
      return;
    }

    const local = await this.files.read_local(path);
    const base = this.baselines[path];
    const local_data = local?.data ?? null;
    const local_changed = base ? local_data !== base.data : local_data !== null;
    if (!remote) {
      if (local) {
        await this.upload(path, undefined, local.data, local.mtime);
      }

      return;
    }

    if (!local_changed) {
      if (local_data !== remote.data && !await this.files.apply_local(path, local_data, remote)) {
        return;
      }

      this.baselines[path] = remote;

      return;
    }
    if (local_data === remote.data) {
      this.baselines[path] = remote;

      return;
    }

    let result = local_data;
    const previous_edit = this.edits[path];
    if (!previous_edit || previous_edit.data !== local_data) {
      this.edits[path] = { data: local_data, mtime: local?.mtime ?? Date.now() };
      await this.store.set("edits", this.edits);
    }

    let mtime = this.edits[path].mtime;
    if (remote.revision !== base?.revision) {
      const local_wins = mtime >= remote.header.mtime;
      const local_text = local_data !== null && local_data.length <= 2 * 1024 * 1024 ? decode_text(local_data) : null;
      if (base?.data !== null && base?.data !== undefined && local_text !== null && remote.data !== null && !remote.header.binary && !base.header.binary) {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const text = merge_text(decoder.decode(from_base64(base.data)), local_text, decoder.decode(from_base64(remote.data)), local_wins);
        result = to_base64(new TextEncoder().encode(text));
        mtime = Math.max(mtime, remote.header.mtime);
      } else if (!local_wins) {
        result = remote.data;
        mtime = remote.header.mtime;
      }
    }

    let state = remote;
    if (result !== remote.data) {
      state = await this.upload(path, remote, result, mtime, local_data);
    }
    if (result !== local_data && !await this.files.apply_local(path, local_data, state)) {
      return;
    }

    this.baselines[path] = state;
  }


  connect_events(): void {
    if (this.socket && this.socket.readyState < 2) {
      return;
    }

    try {
      const version = this.connection.get_version();
      const token = this.connection.get_token();
      const socket = new WebSocket(this.connection.base_url().replace(/^http/, "ws") + "/events");
      this.socket = socket;
      socket.onopen = () => {
        if (version !== this.connection.get_version() || !this.running || this.stopped) {
          socket.close();

          return;
        }

        socket.send(JSON.stringify({ token, after: this.cursor }));
      };
      socket.onmessage = () => this.changed();
      socket.onerror = () => socket.close();
    } catch {
      this.socket = null;
    }
  }


  async tick(): Promise<void> {
    if (this.busy || !this.running || this.stopped) {
      return;
    }

    this.busy = true;
    this.dirty = false;
    try {
      this.set_status("Syncing...");
      if (Date.now() >= this.verify_at) {
        this.files.reads.clear();
        this.verify_at = Date.now() + 60000;
      }
      await this.record_local();
      await this.prepare();
      if (!this.running || this.stopped) {
        return;
      }

      await this.load_policy();
      await this.send_pending();
      let more = true;
      while (more) {
        const response = await this.request("GET", "/changes?after=" + this.cursor);
        if (response.status === 409) {
          throw new Error("Server change log was reset. Sync needs a check.");
        }
        if (response.status !== 200) {
          throw new Error("Unable to read changes");
        }

        const changes = response.json as { cursor: number; path: string; revision: string }[];
        for (const change of changes) {
          this.heads[change.path] = change.revision;
          this.cursor = change.cursor;
        }
        await this.store.set("heads", this.heads);
        await this.store.set("cursor", this.cursor);
        more = changes.length === 500;
      }

      const remote: Record<string, FileState> = Object.create(null);
      for (const revision of Object.values(this.heads)) {
        const cached = Object.values(this.baselines).find((state) => state.revision === revision);
        const state = cached ?? await this.codec.decode(revision);
        remote[state.header.path] = state;
      }
      const paths = new Set([...await this.files.scan(), ...Object.keys(this.baselines), ...Object.keys(remote)]);
      this.paths.reserve(paths);
      await this.sync_renames(remote);
      const conflicts: string[] = [];
      const ordered_paths = [...paths].sort((left, right) => right.split("/").length - left.split("/").length);
      for (const path of ordered_paths) {
        if (!this.running || this.stopped) {
          break;
        }

        if (this.renames.some((rename) => rename.old_path === path || rename.new_path === path)) {
          continue;
        }

        try {
          await this.sync_path(path, remote[path]);
          await this.store.set("baselines", this.baselines);
        } catch (error) {
          if (error instanceof FileChangedError) {
            this.dirty = true;
            continue;
          }
          if (error instanceof PathConflictError) {
            conflicts.push(error.message);
            continue;
          }
          throw error;
        }
      }
      this.connect_events();
      if (Date.now() > this.update_at) {
        this.update_at = Date.now() + 3600000;
        try {
          await this.updater.check();
        } catch (error) {
          new Notice(String(error));
        }
      }
      if (conflicts.length) {
        this.set_status(conflicts[0]);
      } else {
        this.set_status(this.dirty ? "Finishing local changes..." : "Up to date");
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sync failed";
      if (message.startsWith("Server vault settings changed") || message.startsWith("Open the vault named") || message.startsWith("Server change log was reset")) {
        this.running = false;
        this.set_status(message);
      } else {
        this.set_status(message + " Retrying...");
      }
    } finally {
      this.busy = false;
      if (this.stopped) {
        this.store.close();
      } else if (this.mode_changed && !this.key_dismissed) {
        void this.resume();
      } else if (this.dirty && this.running) {
        this.changed();
      }
    }
  }
}
