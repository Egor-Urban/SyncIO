// ./plugin/src/connection.ts

import { Platform, Plugin, requestUrl, RequestUrlResponse } from "obsidian";

import { load_secret_ref } from "./secret_store";
import { hash_bytes } from "./crypto";
import { check_transport } from "./network_policy";
import { as_record } from "./validation";

type ServerResponse = Omit<RequestUrlResponse, "json"> & { readonly json: unknown };



export class Connection {
  private plugin: Plugin;
  server_ip = "";
  server_port = "";
  secret = "";
  password = "";
  status = "Enter connection settings";
  private secret_id = "";
  private password_id = "";
  protocol = "http";
  private protocol_address = "";
  private secure_origin = "";
  private data_context = "";
  private client_id = "";
  private context_scope = "";
  private context_hash = "";
  private context_encryption = false;
  private token = "";
  private expires_at = 0;
  private generation = 0;
  private active_generation: number | null = null;
  private active_check: Promise<void> | null = null;
  private stopped = false;
  private retry_at = 0;
  private save_queue = Promise.resolve();
  on_settings: (() => void) | null = null;
  on_status: ((value: string) => void) | null = null;


  constructor(plugin: Plugin) {
    this.plugin = plugin;
  }


  async load(): Promise<void> {
    const saved = as_record(await this.plugin.loadData());
    this.protocol = saved?.protocol === "https" ? "https" : "http";
    this.server_ip = typeof saved?.server_ip === "string" ? saved.server_ip : "";
    this.server_port = typeof saved?.server_port === "string" ? saved.server_port : "";
    this.context_scope = typeof saved?.context_scope === "string" ? saved.context_scope : "";
    this.context_hash = typeof saved?.context_hash === "string" ? saved.context_hash : "";
    this.context_encryption = saved?.context_encryption === true;
    this.client_id = typeof saved?.client_id === "string" ? saved.client_id : "";
    if (!/^[a-f0-9-]{36}$/.test(this.client_id)) {
      this.client_id = crypto.randomUUID();
      await this.save_local({ client_id: this.client_id });
    }
    this.secure_origin = typeof saved?.secure_origin === "string" ? saved.secure_origin : "";
    if (!this.secure_origin && this.protocol === "https") {
      try {
        this.secure_origin = this.base_url();
      } catch {
        this.secure_origin = "";
      }
    }
    const secret = load_secret_ref(this.plugin.app, saved?.secret_id, "secret");
    const password = load_secret_ref(this.plugin.app, saved?.password_id, "password");
    this.secret_id = secret.id;
    this.password_id = password.id;
    this.secret = secret.value;
    this.password = password.value;
    if (saved?.secret_id !== secret.id || saved?.password_id !== password.id) {
      await this.save_local({ secret_id: secret.id, password_id: password.id });
    }

  }


  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.token = "";
    this.on_status = null;
  }


  set_status(value: string): void {
    this.status = value;
    this.on_status?.(value);
  }


  async save_local(fields: Record<string, unknown>): Promise<void> {
    this.save_queue = this.save_queue.catch(() => {}).then(async () => {
      const current = as_record(await this.plugin.loadData());
      await this.plugin.saveData({ ...current, ...fields });
    });
    await this.save_queue;
  }


  async save_connection(): Promise<void> {
    this.generation += 1;
    this.on_settings?.();
    this.token = "";
    this.expires_at = 0;
    this.data_context = "";
    this.protocol_address = "";
    this.retry_at = Date.now() + 1000;
    this.set_status("Settings changed");
    try {
      this.plugin.app.secretStorage.setSecret(this.secret_id, this.secret);
      this.plugin.app.secretStorage.setSecret(this.password_id, this.password);
      const settings = { protocol: this.protocol, secure_origin: this.secure_origin, server_ip: this.server_ip, server_port: this.server_port, secret_id: this.secret_id, password_id: this.password_id };
      await this.save_local(settings);
    } catch {
      this.set_status("Unable to save settings");
    }
  }


  private get effective_port(): string {
    return this.server_port.trim() || "443";
  }


  has_settings(): boolean {
    return !!(this.server_ip.trim() && this.secret && this.password);
  }


  base_url(): string {
    let host = this.server_ip.trim();
    if (!host) {
      throw new Error("Enter connection settings");
    }
    if (host.includes(":") && !host.startsWith("[")) {
      host = `[${host}]`;
    }

    return new URL(`${this.protocol}://${host}:${this.effective_port}`).origin;
  }


  async use_settings(server: string, secret: string, password: string, context = secret, encryption = false): Promise<void> {
    const url = new URL(server);
    this.protocol = url.protocol.slice(0, -1);
    this.secure_origin = this.protocol === "https" ? url.origin : "";
    this.server_ip = url.hostname;
    this.server_port = url.port || (this.protocol === "http" ? "80" : "");
    this.secret = secret;
    this.password = password;
    this.context_scope = url.host + "/" + await hash_bytes(new TextEncoder().encode(secret));
    this.context_hash = await hash_bytes(new TextEncoder().encode(context));
    this.context_encryption = encryption;
    await this.save_local({ context_scope: this.context_scope, context_hash: this.context_hash, context_encryption: encryption });
    await this.save_connection();
    if (this.status === "Unable to save settings") {
      throw new Error(this.status);
    }
  }


  async send(options: Parameters<typeof requestUrl>[0], timeout_ms = 30000): Promise<ServerResponse> {
    let timer: number | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("Server did not answer")), timeout_ms);
      });

      if (typeof options === "string") {
        options = { url: options };
      }
      check_transport(options.url);
      let identity = {};
      if (this.server_ip.trim() && new URL(options.url).origin === this.base_url()) {
        identity = this.client_headers();
      }
      const request = { ...options, headers: { ...identity, ...options.headers } };

      const response = await Promise.race([requestUrl(request), timeout]);
      if (response.arrayBuffer && response.arrayBuffer.byteLength > 16 * 1024 * 1024) {
        throw new Error("Server response is too large");
      }

      return response;
    } finally {
      window.clearTimeout(timer);
    }
  }


  get_version(): number {
    return this.generation;
  }


  async request(method: string, path: string, data?: unknown, expected_generation = this.generation): Promise<ServerResponse> {
    if (expected_generation !== this.generation) {
      throw new Error("Connection settings changed");
    }

    if (!this.token || this.expires_at < Date.now() + 60000) {
      await this.check_connection(true);
    }

    if (expected_generation !== this.generation) {
      throw new Error("Connection settings changed");
    }
    if (!this.token) {
      throw new Error("Unable to connect");
    }

    const generation = this.generation;
    const options = { url: this.base_url() + path, method, headers: { Authorization: `Bearer ${this.token}` }, contentType: "application/json", body: data === undefined ? undefined : JSON.stringify(data), throw: false };
    let result = await this.send(options);
    if (generation !== this.generation) {
      throw new Error("Connection settings changed");
    }

    if (result.status === 404) {
      this.token = "";
      await this.check_connection(true);
      if (expected_generation !== this.generation || !this.token) {
        throw new Error("Connection settings changed or login failed");
      }

      options.headers.Authorization = `Bearer ${this.token}`;
      result = await this.send(options);
    }

    if (expected_generation !== this.generation) {
      throw new Error("Connection settings changed");
    }

    return result;
  }


  get_token(): string {
    return this.token;
  }


  get_data_context(): string {
    return this.data_context || this.secret;
  }


  encryption_required(): boolean {
    return this.context_encryption;
  }


  client_headers(): Record<string, string> {
    let platform = "desktop";
    if (Platform.isIosApp) {
      platform = "ios";
    } else if (Platform.isAndroidApp) {
      platform = "android";
    } else if (Platform.isMacOS) {
      platform = "macos";
    } else if (Platform.isWin) {
      platform = "windows";
    } else if (Platform.isLinux) {
      platform = "linux";
    }

    return { "X-SyncIO-Client": this.client_id, "X-SyncIO-Platform": platform, "X-SyncIO-Data-Context": "1" };
  }


  private async select_protocol(address: string, generation: number): Promise<string> {
    const secure_origin = new URL("https://" + address).origin;
    if (this.protocol_address === secure_origin) {
      return this.base_url();
    }

    let protocol = "https";
    if (this.secure_origin !== secure_origin) {
      try {
        await this.send({ url: secure_origin + "/session", method: "GET", throw: false }, 4000);
      } catch (error) {
        if (error instanceof Error && /certificate|ERR_CERT|CERT_VERIFY|trust evaluation|-1202/i.test(error.message)) {
          throw new Error("HTTPS certificate could not be verified.");
        }
        protocol = "http";
      }
    }
    if (generation !== this.generation || this.stopped) {
      throw new Error("Connection settings changed");
    }

    if (this.protocol !== protocol && this.token) {
      this.on_settings?.();
    }
    this.protocol = protocol;
    this.protocol_address = secure_origin;
    if (protocol === "https") {
      this.secure_origin = secure_origin;
    }
    check_transport(this.base_url());
    await this.save_local({ protocol, secure_origin: this.secure_origin });
    if (generation !== this.generation || this.stopped) {
      throw new Error("Connection settings changed");
    }

    return this.base_url();
  }


  async check_connection(force = false): Promise<void> {
    if (this.active_check && this.active_generation === this.generation) {
      return this.active_check;
    }

    const check = this.perform_check(force);
    this.active_check = check;
    try {
      await check;
    } finally {
      if (this.active_check === check) {
        this.active_check = null;
      }
    }
  }


  private async perform_check(force = false): Promise<void> {
    const generation = this.generation;
    if (this.stopped || this.active_generation === generation || (!force && Date.now() < this.retry_at)) {
      return;
    }

    if (!this.has_settings()) {
      this.set_status("Enter connection settings");

      return;
    }

    this.active_generation = generation;
    const secret = this.secret;
    const password = this.password;
    this.set_status("Checking...");
    try {
      const host = this.server_ip.trim();
      const port_text = this.effective_port;
      const port = Number(port_text);
      if (!/^[a-zA-Z0-9.:[\]-]+$/.test(host) || !/^\d+$/.test(port_text) || port < 1 || port > 65535) {
        throw new Error("Invalid connection settings");
      }

      let address = host;
      if (host.includes(":") && !host.startsWith("[")) {
        address = `[${host}]`;
      }

      const base_url = await this.select_protocol(`${address}:${port}`, generation);
      let token = this.token;
      let expires_at = this.expires_at;
      let session = null;
      if (token && expires_at > Date.now() + 60000) {
        session = await this.send({ url: base_url + "/session", method: "GET", headers: { Authorization: `Bearer ${token}` }, throw: false });
        if (session.status !== 200) {
          token = "";
        }
      } else {
        token = "";
      }

      if (!token) {
        const body = JSON.stringify({ secret, password });
        const response = await this.send({ url: base_url + "/session", method: "POST", contentType: "application/json", body, throw: false });
        const login = response.status === 200 ? as_record(response.json) : undefined;
        if (typeof login?.token !== "string" || !login.token || typeof login.expires_at !== "number" || !Number.isFinite(login.expires_at)) {
          throw new Error("Unable to connect");
        }

        token = login.token;
        expires_at = login.expires_at * 1000;
        if (expires_at <= Date.now()) {
          throw new Error("Session has expired");
        }

        session = await this.send({ url: base_url + "/session", method: "GET", headers: { Authorization: `Bearer ${token}` }, throw: false });
      }

      const info = session?.status === 200 ? as_record(session.json) : undefined;
      if (typeof info?.initialized !== "boolean") {
        throw new Error("Unable to connect");
      }
      if (info.data_context != null && (typeof info.data_context !== "string" || !info.data_context || info.data_context.length > 512)) {
        throw new Error("Invalid vault context");
      }
      const context = info.data_context ?? secret;
      const context_hash = await hash_bytes(new TextEncoder().encode(context));
      const secret_hash = await hash_bytes(new TextEncoder().encode(secret));
      const context_scope = new URL(base_url).host + "/" + secret_hash;
      const same_scope = this.context_scope === context_scope || this.context_scope === base_url + "/" + secret_hash;
      if (same_scope && this.context_hash && this.context_hash !== context_hash) {
        throw new Error("Server data context changed");
      }
      if (same_scope && this.context_encryption && info.initialized && info.encryption !== true) {
        throw new Error("Server encryption changed");
      }
      const context_encryption = same_scope && this.context_encryption || info.encryption === true;
      if (generation !== this.generation || this.stopped) {
        return;
      }
      if (this.context_scope !== context_scope || this.context_hash !== context_hash || this.context_encryption !== context_encryption) {
        await this.save_local({ context_scope, context_hash, context_encryption });
        this.context_scope = context_scope;
        this.context_hash = context_hash;
        this.context_encryption = context_encryption;
      }

      if (generation === this.generation && !this.stopped) {
        this.data_context = info.data_context ?? "";
        this.token = token;
        this.expires_at = expires_at;
        this.retry_at = Date.now() + 30000;
        this.set_status("✅ Connected");
      }
    } catch (error) {
      if (generation === this.generation && !this.stopped) {
        this.protocol_address = "";
        this.retry_at = Date.now() + 10000;
        const message = error instanceof Error ? error.message : "";
        this.set_status(message === "HTTPS is required for public servers." ? message : "Unable to connect. Retrying...");
      }
    } finally {
      if (this.active_generation === generation) {
        this.active_generation = null;
      }
    }
  }
}
