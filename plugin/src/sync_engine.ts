// ./plugin/src/sync_engine.ts

import { Plugin } from "obsidian";

import { Connection } from "./connection";
import { decode_text, from_base64, hash_bytes, to_base64, VaultCrypto } from "./crypto";
import { FileCodec } from "./file_codec";
import { PathMap, PathConflictError } from "./path_map";
import { FileChangedError, VaultFiles } from "./vault_files";
import { MAX_PLUGIN_SETTINGS_SIZE } from "./plugin_folders";
import { LocalStore } from "./local_store";
import { ChangeQueue } from "./change_queue";
import { BINARY_DATA, FileObject, FileState, FOLDER_DATA, SlotInfo, SyncPolicy } from "./sync_types";
import { encryption_key_id, read_encryption_key } from "./secret_store";
import { ask_key } from "./key_modal";
import { read_policy } from "./sync_policy";
import { merge_result } from "./text_patch";
import { read_changes, read_settings, read_slot, read_snapshot } from "./server_data";
import { as_record, is_list, null_record } from "./validation";

type FileEdit = { data: string | null; mtime: number };

const DEFAULT_POLICY: SyncPolicy = { plugins: [], themes: [], configs: false, plugins_enabled: false, themes_enabled: false };



function compact_state(state: FileState): FileState {
  if (state.header.binary && state.data !== null && state.data !== FOLDER_DATA) {
    return { ...state, data: BINARY_DATA + state.header.hash };
  }

  return state;
}


async function matches_state(data: string | null, state: FileState | undefined): Promise<boolean> {
  if (state?.data?.startsWith(BINARY_DATA)) {
    return data !== null && data !== FOLDER_DATA && await hash_bytes(from_base64(data)) === state.header.hash;
  }

  return data === (state?.data ?? null);
}


async function edit_data(path: string, data: string | null): Promise<string | null> {
  if (data !== null && data !== FOLDER_DATA && (data.length > 2 * 1024 * 1024 || !/\.(md|txt|canvas|json|css|js|ts|svg|csv|yaml|yml)$/i.test(path))) {
    return BINARY_DATA + await hash_bytes(from_base64(data));
  }

  return data;
}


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
  private queue = new ChangeQueue(this.store);
  private local_paths = new Set<string>();
  private remote_states = null_record<FileState>();
  private incoming = new Map<string, string>();
  private scan_at = 0;
  private remote_dirty = true;
  private retry_at = 0;
  private failures = 0;
  private working = new Set<string>();
  private urgent = false;
  private commits = Promise.resolve();
  private poll_at = 0;
  private last_poll = Date.now();
  private info_at = 0;
  private resume_at = 0;
  private cache_at = 0;
  private accepting_urgent = false;
  private urgent_done = Promise.resolve();
  private cipher = new VaultCrypto();
  private running = false;
  private busy = false;
  private namespace = "";
  private connection_version = -1;
  private baselines = null_record<FileState>();
  private heads = null_record<string>();
  private cursor = 0;
  private settings_revision = 0;
  private socket: WebSocket | null = null;
  private socket_retry_at = 0;
  private socket_failures = 0;
  private debounce: number | null = null;
  private dirty = false;
  private stopped = false;
  private resuming = false;
  private setup_busy = false;
  private mode_changed = false;
  private key_dismissed = false;
  private cancel_key: (() => void) | null = null;
  private verify_at = 0;
  private renames: { old_path: string; new_path: string; mtime?: number }[] = [];
  private rename_writes = Promise.resolve();
  private files: VaultFiles;
  private paths: PathMap;
  private codec: FileCodec;
  private edits = null_record<FileEdit>();


  constructor(plugin: Plugin, connection: Connection) {
    this.plugin = plugin;
    this.connection = connection;
    this.paths = new PathMap(plugin.app.vault.adapter, (aliases) => this.store.set("aliases", aliases));
    this.files = new VaultFiles(plugin, () => this.policy, this.paths, (path) => !this.is_renamed(path));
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
    if (this.busy || this.resuming || this.setup_busy) {
      return;
    }

    this.key_dismissed = false;
    this.resuming = true;
    try {
      await this.prepare();
    } finally {
      this.resuming = false;
    }
    if (!this.running) {
      if (this.info?.encryption && !this.key_dismissed) {
        void this.resume();
      } else {
        this.set_status("Ready to start");
      }
    }
  }


  private async prepare(): Promise<void> {
    if (this.stopped) {
      throw new Error("Sync was closed");
    }
    if (!this.connection.has_settings()) {
      throw new Error("Enter connection settings");
    }
    if (!this.connection.get_token()) {
      await this.connection.check_connection(true);
    }
    const previous_info = JSON.stringify(this.info);
    const version = this.connection.get_version();
    const name = this.plugin.app.vault.getName();
    const namespace = await hash_bytes(new TextEncoder().encode(this.connection.base_url() + "/" + this.connection.get_data_context() + "/" + name));
    if (this.stopped) {
      throw new Error("Sync was closed");
    }
    if (namespace !== this.namespace) {
      this.running = false;
      this.socket?.close();
      this.files.reads.clear();
      this.files.plugin_folders.clear();
      if (this.namespace) {
        await this.queue.reset();
      }
      this.store.close();
      this.namespace = namespace;
      this.mode_changed = false;
      this.key_dismissed = false;
      await this.store.open(namespace);
      await this.queue.load();
      this.local_paths.clear();
      this.remote_states = null_record<FileState>();
      this.incoming.clear();
      this.scan_at = 0;
      this.remote_dirty = true;
      this.paths.load(await this.store.get<Record<string, string>>("aliases") ?? {});
      this.baselines = null_record(await this.store.get<Record<string, FileState>>("baselines"));
      for (const [path, state] of Object.entries(this.baselines)) {
        this.baselines[path] = compact_state(state);
      }
      const saved_baselines = await this.store.entries<FileState>("baseline-");
      this.baselines = Object.assign(this.baselines, saved_baselines);
      if (await this.store.get("baselines")) {
        const migrated = null_record<FileState>();
        for (const [path, state] of Object.entries(this.baselines)) {
          migrated["baseline-" + path] = compact_state(state);
        }
        await this.store.set_many(migrated);
        await this.store.remove(["baselines"]);
      }
      this.heads = null_record(await this.store.get<Record<string, string>>("heads"));
      this.cursor = await this.store.get("cursor") ?? 0;
      this.settings_revision = 0;
      this.edits = null_record(await this.store.get<Record<string, FileEdit>>("edits"));
      this.renames = await this.store.get("renames") ?? [];
      const local = as_record(await this.plugin.loadData());
      this.policy = read_policy(await this.store.get("policy") ?? local?.draft_policy ?? DEFAULT_POLICY);
    }
    const trusted = await this.store.get<SlotInfo>("identity");
    this.info = trusted ?? null;
    this.connection_version = version;
    const response = await this.connection.request("GET", "/session", undefined, version);
    if (response.status !== 200) {
      throw new Error("Unable to connect");
    }

    const info = read_slot(response.json);
    if (info.initialized && this.connection.encryption_required() && !info.encryption) {
      throw new Error("Server vault settings changed. Sync was stopped.");
    }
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
    this.info_at = Date.now() + 30000;
    if (JSON.stringify(info) !== previous_info) {
      this.on_info?.();
    }
  }


  async start(encryption: boolean, password: string, automatic = false): Promise<void> {
    if (this.running || this.busy || this.stopped || this.resuming || this.setup_busy) {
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
      if (!use_encryption && this.connection.encryption_required()) {
        this.key_dismissed = true;
        throw new Error("Encryption is required for this vault");
      }
      if (encryption && this.info!.initialized && !this.info!.encryption) {
        this.key_dismissed = true;
        throw new Error("Server encryption does not match these settings");
      }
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

        const info = read_slot(response.json);
        if (!info.initialized || info.encryption !== use_encryption || info.vault_name !== this.plugin.app.vault.getName()) {
          throw new Error("Server setup response is not valid");
        }
        this.info = info;
      }

      this.cipher = new VaultCrypto();
      this.codec = new FileCodec(this.connection, this.store, this.cipher, this.info!.epoch ?? 0, this.info!.protocol ?? 1);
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
    if (this.busy || this.running || this.stopped || this.resuming || this.key_dismissed || this.setup_busy) {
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
      const info = this.info;
      if (!blocked && this.namespace && info && await this.store.get("started")) {
        try {
          this.cipher = new VaultCrypto();
          this.codec = new FileCodec(this.connection, this.store, this.cipher, info.epoch ?? 0, info.protocol ?? 1);
          if (info.encryption) {
            const key = read_encryption_key(this.plugin.app, this.namespace);
            if (!key || !info.crypto) {
              throw new Error("Enter the encryption key");
            }

            await this.cipher.verify(key, info.crypto);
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
      if (this.stopped) {
        await this.queue.flush().catch(() => {});
        this.store.close();
      }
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
    const baselines = null_record<FileState>();
    const heads = null_record<string>();
    const edits = null_record<FileEdit>();
    await this.store.remove(Object.keys(this.baselines).map((path) => "baseline-" + path));
    await this.store.set_many({ identity: info, baselines, heads, edits, cursor: 0, pending: null, renames: [], started: true });
    this.baselines = baselines;
    this.heads = heads;
    this.edits = edits;
    this.cursor = 0;
    this.renames = [];
    this.settings_revision = 0;
    this.mode_changed = false;
    this.files.reads.clear();
    this.remote_states = null_record<FileState>();
    this.incoming.clear();
    this.scan_at = 0;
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
      if (current.status !== 200) {
        throw new Error("Unable to read sync settings");
      }
      const { revision: settings_revision, policy } = read_settings(current.json);
      if (policy !== undefined) {
        const plain = await new VaultCrypto().unpack(policy, "sync-policy-v1");
        this.policy = read_policy(JSON.parse(plain));
      }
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

      const info = read_slot(response.json);
      if (!info.encryption || info.epoch !== epoch + 1 || info.vault_name !== this.info.vault_name || !info.crypto) {
        throw new Error("Vault settings changed");
      }

      this.info = info;
      await cipher.verify(key, info.crypto);
      this.cipher = cipher;
      this.codec = new FileCodec(this.connection, this.store, cipher, info.epoch, info.protocol ?? 1);
      await this.reset_mode(info);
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


  async change_setup(change: () => Promise<void>): Promise<void> {
    if (this.setup_busy || this.stopped) {
      throw new Error("Setup is busy. Try again.");
    }

    this.setup_busy = true;
    this.invalidate();
    try {
      while (this.busy || this.resuming) {
        if (this.stopped) {
          throw new Error("Sync was closed");
        }
        await new Promise((resolve) => window.setTimeout(resolve, 50));
      }
      if (this.stopped) {
        throw new Error("Sync was closed");
      }
      this.invalidate();
      await change();
    } finally {
      this.setup_busy = false;
    }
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
      void this.queue.flush().finally(() => this.store.close()).catch(() => {});
    }
  }


  changed(path?: string, recursive = false): void {
    this.dirty = true;
    if (path) {
      this.files.reads.delete(path);
      const logical = this.paths.to_remote(path);
      const paths = new Set([logical]);
      if (recursive) {
        for (const known of [...this.local_paths, ...Object.keys(this.baselines)]) {
          if (known.startsWith(logical + "/")) {
            paths.add(known);
          }
        }
      }
      const parts = logical.split("/");
      for (let index = 1; index < parts.length; index++) {
        paths.add(parts.slice(0, index).join("/"));
      }
      this.queue.add([...paths].filter((item) => this.files.allowed(item)));
    } else {
      this.files.reads.clear();
      this.scan_at = 0;
      this.remote_dirty = true;
      const socket = this.socket;
      this.socket = null;
      socket?.close();
      this.socket_retry_at = 0;
      this.socket_failures = 0;
    }
    if (!path) {
      this.retry_at = 0;
    }
    if (this.debounce !== null) {
      window.clearTimeout(this.debounce);
    }

    this.debounce = window.setTimeout(() => this.poll(), 300);
    if (path && this.busy && !this.urgent && this.accepting_urgent) {
      this.urgent_done = this.flush_urgent().catch(() => {});
    }
  }


  async renamed(old_path: string, new_path: string): Promise<void> {
    if (!this.namespace) {
      return;
    }

    const old_local = old_path;
    const new_local = new_path;
    old_path = this.paths.to_remote(old_local);
    new_path = this.paths.to_remote(new_local);
    const known = new Set([old_path, ...Object.keys(this.baselines), ...Object.keys(this.remote_states), ...this.local_paths, ...this.working, ...Object.keys(this.queue.snapshot())]);
    const paths = [...known].sort((left, right) => right.split("/").length - left.split("/").length);
    for (const path of paths) {
      if (path === old_path || path.startsWith(old_path + "/")) {
        this.renames.push({ old_path: path, new_path: new_path + path.slice(old_path.length), mtime: Date.now() });
      }
    }
    const changed = new Set<string>();
    for (const path of paths) {
      if (path === old_path || path.startsWith(old_path + "/")) {
        changed.add(path);
        changed.add(new_path + path.slice(old_path.length));
      }
    }
    this.queue.add(changed);
    this.dirty = true;
    const saved = this.store.set("renames", this.renames);
    const operation = this.rename_writes.then(async () => {
      await saved;
      await this.paths.renamed(old_local, new_local);
      const stat = await this.plugin.app.vault.adapter.stat(new_local);
      if (stat?.type === "folder") {
        this.queue.add(await this.files.scan(new_local));
      }
      await this.queue.flush();
    });
    this.rename_writes = operation.catch(() => {});
    if (this.debounce !== null) {
      window.clearTimeout(this.debounce);
    }
    this.debounce = window.setTimeout(() => this.poll(), 300);
    await operation;
  }


  private is_renamed(path: string): boolean {
    return this.renames.some((rename) => path === rename.old_path || path.startsWith(rename.old_path + "/"));
  }



  async record_local(paths: Iterable<string>): Promise<void> {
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
      const saved = await edit_data(path, data);
      if (await matches_state(data, this.baselines[path])) {
        delete this.edits[path];
      } else if (this.edits[path]?.data !== saved) {
        this.edits[path] = { data: saved, mtime: local?.mtime ?? this.queue.time(path) };
      }
    }
    await this.store.set("edits", this.edits);
  }



  async load_policy(): Promise<void> {
    const response = await this.request("GET", "/settings");
    if (response.status !== 200) {
      throw new Error("Unable to read sync settings");
    }

    const { revision, policy: packed_policy } = read_settings(response.json);
    if (packed_policy !== undefined) {
      const policy = read_policy(JSON.parse(await this.cipher.unpack(packed_policy, "sync-policy-v1")));
      if (revision < this.settings_revision) {
        return;
      }

      this.settings_revision = revision;
      if (JSON.stringify(this.policy) !== JSON.stringify(policy)) {
        this.policy = policy;
        await this.store.set("policy", policy);
        this.scan_at = 0;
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

    this.settings_revision = read_settings(response.json).revision;
    this.policy = policy;
    await this.store.set("policy", policy);
    this.changed();
    this.on_policy?.();
  }


  async upload(path: string, base: FileState | undefined, data: string | null, mtime: number, source = data, snapshot = false): Promise<FileState> {
    const item = await this.codec.make_object(path, base, data, mtime, snapshot);
    item.source = source;
    await this.commit_items([item]);

    return item.state;
  }


  private async commit_items(items: { object: FileObject; state: FileState; source: string | null }[]): Promise<void> {
    const commit = this.commits.then(async () => {
      const pending = [];
      for (const item of items) {
        const state = compact_state(item.state);
        let source = item.source;
        if (item.state.header.binary && source !== null && source !== FOLDER_DATA) {
          source = BINARY_DATA + await hash_bytes(from_base64(source));
        }
        pending.push({ object: item.object, state, source });
      }
      await this.store.set("pending", { items: pending });
      if (!await this.send_pending()) {
        throw new Error("Sync settings changed");
      }
    });
    this.commits = commit.catch(() => {});
    await commit;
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
    if (response.status === 424) {
      await this.store.set("pending", null);
      throw new Error("Upload blocks again");
    }
    if (response.status !== 200) {
      throw new Error("Unable to upload file");
    }

    for (const item of pending.items) {
      const path = item.state.header.path;
      this.heads[item.object.path] = item.object.revision;
      this.remote_states[path] = item.state;
      if (item.source === item.state.data) {
        this.baselines[path] = compact_state(item.state);
        this.incoming.delete(path);
      } else {
        this.incoming.set(path, item.object.revision);
      }
    }
    const saved: Record<string, unknown> = { pending: null };
    for (const item of pending.items) {
      saved["object-" + item.object.revision] = item.object;
      if (item.source === item.state.data) {
        saved["baseline-" + item.state.header.path] = compact_state(item.state);
      }
    }
    await this.store.set_many(saved);

    return true;
  }


  async sync_renames(remote: Record<string, FileState>): Promise<void> {
    const expanded = new Map<object, Set<string>>();
    let writing;
    do {
      writing = this.rename_writes;
      await writing;
    } while (writing !== this.rename_writes);
    while (this.renames.length) {
      const rename = this.renames[0];
      let destination = rename.new_path;
      for (const next of this.renames.slice(1)) {
        if (destination === next.old_path || destination.startsWith(next.old_path + "/")) {
          destination = next.new_path + destination.slice(next.old_path.length);
        }
      }
      const before = remote[rename.old_path];
      const after = remote[destination];
      let local;
      let old_local;
      try {
        local = await this.files.read_local(destination);
        old_local = await this.files.read_local(rename.old_path);
      } catch (error) {
        if (error instanceof FileChangedError) {
          this.dirty = true;

          return;
        }
        throw error;
      }
      const seen = expanded.get(rename) ?? new Set<string>();
      expanded.set(rename, seen);
      const children = old_local ? [] : Object.keys(remote).filter((path) => path.startsWith(rename.old_path + "/") && remote[path].data !== null && !seen.has(path) && !this.renames.some((item) => item.old_path === path));
      if (children.length) {
        for (const path of children) {
          seen.add(path);
        }
        children.sort((left, right) => right.split("/").length - left.split("/").length);
        this.renames.unshift(...children.map((path) => ({ old_path: path, new_path: rename.new_path + path.slice(rename.old_path.length), mtime: rename.mtime })));
        await this.store.set("renames", this.renames);
        continue;
      }
      if (rename.old_path !== destination && this.files.allowed(rename.old_path) && this.files.allowed(destination)) {
        const mtime = Math.max(rename.mtime ?? Date.now(), local?.mtime ?? 0);
        const items = [];
        const base = this.baselines[rename.old_path];
        const same_source = before && (base ? before.revision === base.revision : before.header.folder || local && await matches_state(local.data, before));
        if (!old_local && before && before.data !== null && same_source) {
          items.push(await this.codec.make_object(rename.old_path, before, null, mtime));
        }
        if (local && after?.data == null) {
          items.push(await this.codec.make_object(destination, after, local.data, mtime));
        }
        if (items.length) {
          await this.commit_items(items);
        }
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
    const plugin_state = this.files.is_plugin_state(path);
    if (plugin_state && !local) {
      return; // Apply the activation state only after the plugin files are present.
    }
    const base = this.baselines[path];
    const local_data = local?.data ?? null;
    const local_changed = base ? !await matches_state(local_data, base) : !plugin_state && local_data !== null;
    if (!remote) {
      if (local) {
        await this.upload(path, undefined, local.data, local.mtime);
      }

      return;
    }

    if (await matches_state(local_data, remote) && (this.info?.protocol ?? 1) >= 2 && (remote.protocol ?? 1) < 2) {
      this.baselines[path] = await this.upload(path, remote, local_data, local?.mtime ?? remote.header.mtime, local_data, true);

      return;
    }

    if (local_data === FOLDER_DATA && remote.data === null) {
      const children = await this.files.scan();
      if (children.some((child) => child.startsWith(path + "/"))) {
        const mtime = Math.max(local!.mtime, remote.header.mtime, Date.now());
        this.baselines[path] = await this.upload(path, remote, FOLDER_DATA, mtime);

        return;
      }
    }

    if (await matches_state(local_data, remote)) {
      this.baselines[path] = compact_state(remote);

      return;
    }
    if (!local_changed) {
      if (local_data !== remote.data && !await this.files.apply_local(path, local_data, remote)) {
        return;
      }

      this.baselines[path] = compact_state(remote);

      return;
    }
    let result = local_data;
    const previous_edit = this.edits[path];
    const saved_edit = await edit_data(path, local_data);
    if (!previous_edit || previous_edit.data !== saved_edit) {
      this.edits[path] = { data: saved_edit, mtime: local?.mtime ?? this.queue.time(path) };
      await this.store.set("edits", this.edits);
    }

    let mtime = this.edits[path].mtime;
    if (remote.revision !== base?.revision) {
      const local_wins = mtime >= remote.header.mtime;
      const local_text = local_data !== null && local_data.length <= 2 * 1024 * 1024 ? decode_text(local_data) : null;
      if (base?.data !== null && base?.data !== undefined && local_text !== null && remote.data !== null && !remote.header.binary && !base.header.binary) {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        const merged = merge_result(decoder.decode(from_base64(base.data)), local_text, decoder.decode(from_base64(remote.data)), local_wins);
        if (merged.conflict) {
          await this.preserve_conflict(path, local_wins ? remote.data : local_data, local_wins ? remote : base);
        }
        result = to_base64(new TextEncoder().encode(merged.text));
        mtime = Math.max(mtime, remote.header.mtime);
      } else if (!local_wins) {
        await this.preserve_conflict(path, local_data, base ?? remote);
        result = remote.data;
        mtime = remote.header.mtime;
      } else {
        await this.preserve_conflict(path, remote.data, remote);
      }
    }

    let state = remote;
    if (result !== remote.data) {
      state = await this.upload(path, remote, result, mtime, local_data);
    }
    if (result !== local_data && !await this.files.apply_local(path, local_data, state)) {
      return;
    }

    this.baselines[path] = compact_state(state);
  }


  connect_events(): void {
    if (Date.now() < this.socket_retry_at || this.socket && this.socket.readyState < 2) {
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

        this.socket_failures = 0;
        const headers = this.connection.client_headers();
        socket.send(JSON.stringify({ token, after: this.cursor, client_id: headers["X-SyncIO-Client"], platform: headers["X-SyncIO-Platform"] }));
      };
      socket.onmessage = () => {
        this.remote_dirty = true;
        this.retry_at = 0;
        this.debounce = window.setTimeout(() => { void this.tick(); }, 0);
      };
      socket.onerror = () => socket.close();
      socket.onclose = () => {
        if (this.socket === socket) {
          this.socket = null;
          this.socket_failures++;
          this.socket_retry_at = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(this.socket_failures - 1, 5));
          this.remote_dirty = true;
        }
      };
    } catch {
      this.socket = null;
      this.socket_failures++;
      this.socket_retry_at = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(this.socket_failures - 1, 5));
    }
  }


  private priority(path: string): number {
    if (this.files.is_plugin_state(path)) {
      return 5;
    }
    const active = this.plugin.app.workspace.getActiveFile?.()?.path;
    const state = this.remote_states[path] ?? this.baselines[path];
    const text = /\.(md|txt|canvas|json|css|js|ts|svg|csv|yaml|yml)$/i.test(path) && !state?.header.binary;
    if (text && active && this.paths.to_remote(active) === path) {
      return 0;
    }

    if (state?.header.folder) {
      return state.data === null ? 4 : 2;
    }

    return text ? 1 : 3;
  }


  private async preserve_conflict(path: string, data: string | null, source: FileState): Promise<void> {
    if (data === null || data === FOLDER_DATA) {
      return;
    }

    const hash = await hash_bytes(from_base64(data));
    const parts = path.split("/");
    const name = parts.pop()!;
    const dot = name.lastIndexOf(".");
    const extension = dot > 0 && name.length - dot < 30 ? name.slice(dot) : "";
    const original = extension ? name.slice(0, dot) : name;
    for (let count = 0; count < 1000; count++) {
      const suffix = " (conflict-" + hash.slice(0, 10) + (count ? "-" + count : "") + ")";
      const stem = Array.from(original);
      while (new TextEncoder().encode(stem.join("") + suffix + extension).length > 255) {
        stem.pop();
      }
      const copy = [...parts, stem.join("") + suffix + extension].join("/");
      const existing = await this.files.read_local(copy, true);
      if (existing?.data === data) {
        this.changed(this.paths.to_local(copy));

        return;
      }
      if (existing) {
        continue;
      }

      const header = { ...source.header, path: copy, folder: false, chunks: false, hash, depth: 0, mtime: Date.now() };
      if (await this.files.apply_local(copy, null, { data, header, revision: null })) {
        this.local_paths.add(copy);
        this.changed(this.paths.to_local(copy));

        return;
      }
    }
    throw new Error("Unable to save a conflict copy");
  }


  private async restore_snapshot(): Promise<void> {
    const heads = null_record<string>();
    let after = "";
    let cursor = 0;
    const visited = new Set<string>();
    while (true) {
      const response = await this.request("GET", "/snapshot?after=" + encodeURIComponent(after));
      if (response.status !== 200) {
        throw new Error("Unable to read the server snapshot");
      }
      const snapshot = read_snapshot(response.json);
      if (!after) {
        cursor = snapshot.cursor;
      }
      for (const entry of snapshot.entries) {
        heads[entry.path] = entry.revision;
      }
      const next = snapshot.next;
      if (!next) {
        break;
      }
      if (next === after || visited.has(next)) {
        throw new Error("Invalid server snapshot");
      }
      visited.add(next);
      after = next;
    }
    await this.store.set_many({ heads, cursor });
    this.heads = heads;
    this.cursor = cursor;
    this.remote_states = null_record<FileState>();
    this.incoming.clear();
    this.scan_at = 0;
  }


  private async flush_urgent(): Promise<void> {
    if (this.urgent || !this.running || this.stopped || !this.accepting_urgent) {
      return;
    }

    this.urgent = true;
    try {
      const queued = this.queue.snapshot();
      const paths = new Set(Object.keys(queued));
      if (this.remote_dirty) {
        this.remote_dirty = false;
        const changes: { path: string; revision: string }[] = [];
        const read = this.commits.then(async () => {
          let more = true;
          while (more) {
            const response = await this.request("GET", "/changes?after=" + this.cursor);
            const values = response.status === 200 ? response.json : undefined;
            if (!is_list(values)) {
              this.remote_dirty = true;

              return;
            }
            const page = read_changes(values, this.cursor);
            for (const change of page) {
              this.heads[change.path] = change.revision;
              this.cursor = change.cursor;
              changes.push(change);
            }
            more = page.length === 500;
          }
          if (changes.length) {
            await this.store.set_many({ heads: this.heads, cursor: this.cursor });
          }
        });
        this.commits = read.catch(() => {});
        await read;
        for (const change of changes) {
          if (this.heads[change.path] !== change.revision) {
            continue;
          }
          const object = await this.codec.fetch_object(change.revision);
          const header = await this.codec.header(change.revision);
          if (object.path !== change.path) {
            throw new Error("Change path check failed");
          }
          if (this.baselines[header.path]?.revision === change.revision) {
            continue;
          }
          const data = object.mode === "delete" ? null : header.folder ? FOLDER_DATA : BINARY_DATA + header.hash;
          this.remote_states[header.path] = { revision: change.revision, data, header, protocol: object.v };
          this.incoming.set(header.path, change.revision);
          paths.add(header.path);
          if (this.working.has(header.path)) {
            this.remote_dirty = true;
          }
        }
      }
      for (const path of paths) {
        if (this.working.has(path) || this.is_renamed(path) || this.priority(path) > 1 || !this.files.allowed(path)) {
          continue;
        }
        const remote_path = await this.cipher.path(path);
        if (this.heads[remote_path] && !this.remote_states[path]) {
          continue;
        }
        const stat = await this.plugin.app.vault.adapter.stat(this.paths.to_local(path));
        if (stat && stat.size > 1024 * 1024) {
          continue;
        }
        this.working.add(path);
        try {
          await this.record_local([path]);
          await this.load_remote(path);
          await this.sync_path(path, this.remote_states[path]);
          if (this.baselines[path]) {
            await this.store.set("baseline-" + path, this.baselines[path]);
          }
          const local = await this.files.read_local(path, true);
          if (await matches_state(local?.data ?? null, this.baselines[path])) {
            this.queue.acknowledge(path, queued[path]);
            delete this.edits[path];
          }
        } finally {
          this.working.delete(path);
        }
      }
      await this.queue.flush();
    } finally {
      this.urgent = false;
    }
  }


  poll(): void {
    if (this.setup_busy) {
      return;
    }
    const now = Date.now();
    const paused = now - this.last_poll > 10000;
    this.last_poll = now;
    if (paused && !this.stopped) {
      this.changed();
      this.resume_at = 0;
    }
    if (this.stopped || this.busy || this.resuming || Date.now() < this.retry_at) {
      return;
    }
    if (!this.running) {
      if (Date.now() >= this.resume_at) {
        this.resume_at = Date.now() + 10000;
        void this.resume();
      }

      return;
    }
    if (this.remote_dirty || Object.keys(this.queue.snapshot()).length || Date.now() >= this.scan_at || Date.now() >= this.poll_at || !this.socket && Date.now() >= this.socket_retry_at) {
      void this.tick();
    }
  }


  private async load_remote(path: string): Promise<void> {
    const revision = this.incoming.get(path);
    if (revision) {
      this.remote_states[path] = await this.codec.decode(revision);
      this.incoming.delete(path);
    }
  }


  private async refresh_plugin_folders(): Promise<void> {
    if (!this.policy.plugins_enabled && !this.policy.configs) {
      this.files.plugin_folders.clear();
      return;
    }

    const settings = [];
    const remote_paths = [];
    for (const [path, state] of Object.entries(this.remote_states)) {
      if (state.data === null) {
        continue;
      }

      remote_paths.push(state.header.folder ? path + "/" : path);
      if (this.files.plugin_folders.is_settings(path) && !state.header.folder &&
        (state.header.size ?? 0) <= MAX_PLUGIN_SETTINGS_SIZE &&
        (!state.header.chunks || state.header.size !== undefined)) {
        await this.load_remote(path);
        const content = this.remote_states[path].data;
        if (content !== null && content.length <= Math.ceil(MAX_PLUGIN_SETTINGS_SIZE / 3) * 4) {
          const text = decode_text(content);
          if (text !== null) {
            settings.push({ path, text });
          }
        }
      }
    }

    if (await this.files.plugin_folders.refresh(settings, remote_paths)) {
      this.scan_at = 0;
    }
  }


  private async send_small_batch(paths: string[], queued: Record<string, number>): Promise<void> {
    const items: { object: FileObject; state: FileState; source: string | null }[] = [];
    const selected: string[] = [];
    const send = async () => {
      if (!items.length) {
        return;
      }

      await this.commit_items(items);
      for (const path of selected) {
        const local = await this.files.read_local(path, true);
        if (await matches_state(local?.data ?? null, this.baselines[path])) {
          this.queue.acknowledge(path, queued[path]);
          delete this.edits[path];
        }
        this.working.delete(path);
      }
      items.length = 0;
      selected.length = 0;
    };
    try {
      for (const path of paths) {
        if (this.priority(path) > 1 || this.working.has(path) || this.is_renamed(path) || !this.files.allowed(path) || this.incoming.has(path) || this.renames.some((rename) => rename.new_path === path)) {
          continue;
        }
        const remote = this.remote_states[path];
        const base = this.baselines[path];
        if (remote && remote.revision !== base?.revision) {
          continue;
        }
        const stat = await this.plugin.app.vault.adapter.stat(this.paths.to_local(path));
        if (!stat || stat.type !== "file" || stat.size > 256 * 1024) {
          continue;
        }
        this.working.add(path);
        try {
          const local = await this.files.read_local(path, true);
          if (local && !await matches_state(local.data, base)) {
            const item = await this.codec.make_object(path, remote, local.data, local.mtime);
            items.push(item);
            selected.push(path);
          } else {
            this.working.delete(path);
          }
        } catch (error) {
          this.working.delete(path);
          if (error instanceof FileChangedError) {
            this.dirty = true;
            continue;
          }
          throw error;
        }
        if (items.length === 10) {
          await send();
        }
      }
      await send();
    } finally {
      for (const path of selected) {
        this.working.delete(path);
      }
    }
  }


  async tick(): Promise<void> {
    if (this.busy || !this.running || this.stopped || this.setup_busy) {
      return;
    }

    this.busy = true;
    this.dirty = false;
    try {
      await this.queue.flush();
      this.set_status("Syncing...");
      const read_remote = this.remote_dirty || Date.now() >= this.poll_at;
      this.remote_dirty = false;
      if (Date.now() >= this.info_at || read_remote) {
        await this.prepare();
      }
      if (!this.running || this.stopped) {
        return;
      }
      if (read_remote) {
        await this.load_policy();
      }
      if (read_remote) {
        let more = true;
        let restored = false;
        while (more) {
          const response = await this.request("GET", "/changes?after=" + this.cursor);
          if (response.status === 409 && !restored && (this.info?.protocol ?? 1) >= 2) {
            await this.restore_snapshot();
            restored = true;
            continue;
          }
          if (response.status === 409) {
            throw new Error("Server change log was reset. Sync needs a check.");
          }
          const values = response.status === 200 ? response.json : undefined;
          if (!is_list(values)) {
            throw new Error("Unable to read changes");
          }

          const changes = read_changes(values, this.cursor);
          for (const change of changes) {
            this.heads[change.path] = change.revision;
            this.cursor = change.cursor;
          }
          if (changes.length) {
            await this.store.set_many({ heads: this.heads, cursor: this.cursor });
          }
          more = changes.length === 500;
        }
      }
      this.poll_at = Date.now() + (this.socket?.readyState === 1 ? 30000 : 10000);
      this.codec.blocks.on_progress = async () => {
        if (this.stopped || !this.running) {
          throw new Error("Sync was closed");
        }
        await this.flush_urgent();
      };
      const cached_states = new Map(Object.values(this.baselines).map((state) => [state.revision, state]));
      const known_revisions = new Set(Object.values(this.remote_states).map((state) => state.revision));
      await this.codec.preload(Object.values(this.heads).filter((revision) => !cached_states.has(revision) && !known_revisions.has(revision)));
      for (const [path, revision] of Object.entries(this.heads)) {
        const known = cached_states.get(revision);
        if (known) {
          this.remote_states[known.header.path] = known;
          this.incoming.delete(known.header.path);
        } else if (!known_revisions.has(revision)) {
          const object = await this.codec.fetch_object(revision);
          const header = await this.codec.header(revision);
          if (object.path !== path) {
            throw new Error("Change path check failed");
          }
          const data = object.mode === "delete" ? null : header.folder ? FOLDER_DATA : BINARY_DATA + header.hash;
          this.remote_states[header.path] = { revision, data, header, protocol: object.v };
          this.incoming.set(header.path, revision);
        }
      }
      if (read_remote || Date.now() >= this.scan_at) {
        await this.refresh_plugin_folders();
      }
      await this.send_pending();
      this.accepting_urgent = true;
      const sweep = new Set<string>();
      const scan_due = Date.now() >= this.scan_at;
      if (scan_due || read_remote) {
        for (const path of this.files.plugin_states()) {
          sweep.add(path);
        }
      }
      if (scan_due) {
        const scanned = await this.files.scan();
        for (const path of [...scanned, ...this.local_paths, ...Object.keys(this.baselines)]) {
          sweep.add(path);
        }
        this.local_paths = new Set(scanned);
        this.scan_at = Date.now() + 300000;
        this.files.reads.clear();
      }
      const queued = this.queue.snapshot();
      const paths = new Set([...Object.keys(queued), ...sweep]);
      for (const [path, state] of Object.entries(this.remote_states)) {
        if (this.baselines[path]?.revision !== state.revision) {
          paths.add(path);
        }
      }
      this.paths.reserve(new Set([...this.local_paths, ...Object.keys(this.baselines), ...Object.keys(this.remote_states)]));
      this.accepting_urgent = false;
      await this.urgent_done;
      await this.sync_renames(this.remote_states);
      this.accepting_urgent = true;
      const conflicts: string[] = [];
      const ordered_paths = [...paths].sort((left, right) => this.priority(left) - this.priority(right) || right.split("/").length - left.split("/").length);
      await this.send_small_batch(ordered_paths, queued);
      for (const path of ordered_paths) {
        if (!this.running || this.stopped) {
          break;
        }
        if (this.working.has(path) || this.is_renamed(path) || this.renames.some((rename) => rename.new_path === path)) {
          continue;
        }
        if (!this.files.allowed(path)) {
          this.queue.acknowledge(path, queued[path]);
          continue;
        }
        this.working.add(path);
        try {
          await this.record_local([path]);
          await this.load_remote(path);
          const previous = this.baselines[path];
          await this.sync_path(path, this.remote_states[path]);
          if (previous !== this.baselines[path]) {
            await this.store.set("baseline-" + path, this.baselines[path]);
          }
          if ((this.info?.protocol ?? 1) >= 2 && (this.baselines[path]?.protocol ?? 1) < 2) {
            this.queue.add([path]);
          }
          const local = await this.files.read_local(path);
          if (local) {
            this.local_paths.add(path);
          } else {
            this.local_paths.delete(path);
          }
          if (await matches_state(local?.data ?? null, this.baselines[path])) {
            this.queue.acknowledge(path, queued[path]);
            delete this.edits[path];
            await this.codec.release_downloads(this.baselines[path]?.revision ?? null);
          }
          if (this.baselines[path]?.header.binary && !this.baselines[path]?.header.folder) {
            this.files.reads.delete(this.paths.to_local(path));
            this.remote_states[path] = this.baselines[path];
          }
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
        } finally {
          const state = this.remote_states[path];
          if (state?.header.binary && !state.header.folder) {
            this.remote_states[path] = compact_state(state);
            this.files.reads.delete(this.paths.to_local(path));
            if (state.revision && state.revision !== this.baselines[path]?.revision) {
              this.incoming.set(path, state.revision);
            }
          }
          this.working.delete(path);
        }
      }
      this.accepting_urgent = false;
      await this.urgent_done;
      await this.commits;
      await this.store.set("edits", this.edits);
      await this.queue.flush();
      if (Date.now() >= this.cache_at) {
        const keep = new Set(Object.values(this.heads));
        const blocks = new Set<string>();
        for (const state of Object.values(this.baselines)) {
          if (state.revision) {
            keep.add(state.revision);
          }
        }
        for (const id of keep) {
          const object = await this.store.get<FileObject>("object-" + id);
          for (const block of object?.chunks ?? []) {
            blocks.add(block);
          }
        }
        await this.store.clean_cache(keep, blocks);
        this.cache_at = Date.now() + 3600000;
      }
      this.failures = 0;
      this.retry_at = 0;
      this.connect_events();
      this.set_status(conflicts[0] ?? (this.dirty ? "Finishing local changes..." : "Up to date"));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Sync failed";
      this.remote_dirty = true;
      this.failures++;
      this.retry_at = Date.now() + Math.min(30000, 1000 * 2 ** Math.min(this.failures - 1, 5));
      if (message.startsWith("Server vault settings changed") || message.startsWith("Open the vault named") || message.startsWith("Server change log was reset")) {
        this.running = false;
        this.set_status(message);
      } else {
        this.set_status(message + " Retrying...");
      }
    } finally {
      this.accepting_urgent = false;
      await this.urgent_done;
      this.busy = false;
      if (this.stopped) {
        await this.queue.flush().catch(() => {});
        this.store.close();
      } else if (this.mode_changed && !this.key_dismissed) {
        void this.resume();
      } else if (this.dirty && this.running) {
        this.debounce = window.setTimeout(() => this.poll(), 300);
      }
    }
  }
}
