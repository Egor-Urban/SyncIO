// ./plugin/src/connection.ts

import { Plugin, requestUrl, RequestUrlResponse } from "obsidian";

import { load_secret_ref } from "./secret_store";



export class Connection {
  private plugin: Plugin;
  server_ip = "127.0.0.1";
  server_port = "8000";
  secret = "";
  password = "";
  status = "Enter connection settings";
  private secret_id = "";
  private password_id = "";
  protocol = "http";
  private protocol_address = "";
  private secure_origin = "";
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
    const saved = await this.plugin.loadData();
    this.protocol = saved?.protocol ?? "http";
    this.server_ip = saved?.server_ip ?? this.server_ip;
    this.server_port = saved?.server_port ?? this.server_port;
    this.secure_origin = saved?.secure_origin ?? "";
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
      const current = await this.plugin.loadData() ?? {};
      await this.plugin.saveData({ ...current, ...fields });
    });
    await this.save_queue;
  }


  async save_connection(): Promise<void> {
    this.generation += 1;
    this.on_settings?.();
    this.token = "";
    this.expires_at = 0;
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


  base_url(): string {
    let host = this.server_ip.trim();
    if (host.includes(":") && !host.startsWith("[")) {
      host = `[${host}]`;
    }

    return new URL(`${this.protocol}://${host}:${this.server_port}`).origin;
  }


  async send(options: Parameters<typeof requestUrl>[0], timeout_ms = 30000): Promise<RequestUrlResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Server did not answer")), timeout_ms);
      });

      return await Promise.race([requestUrl(options), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }


  get_version(): number {
    return this.generation;
  }


  async request(method: string, path: string, data?: unknown, expected_generation = this.generation): Promise<RequestUrlResponse> {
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


  private async select_protocol(address: string, generation: number): Promise<string> {
    const secure_origin = new URL("https://" + address).origin;
    if (this.protocol_address === secure_origin) {
      return this.base_url();
    }

    let protocol = "https";
    if (this.secure_origin !== secure_origin) {
      try {
        await this.send({ url: secure_origin + "/session", method: "GET", throw: false }, 4000);
      } catch {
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

    if (!this.secret || !this.password) {
      this.set_status("Enter connection settings");

      return;
    }

    this.active_generation = generation;
    const secret = this.secret;
    const password = this.password;
    this.set_status("Checking...");
    try {
      const host = this.server_ip.trim();
      const port_text = this.server_port.trim();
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
        if (response.status !== 200 || typeof response.json.token !== "string" || !response.json.token || !Number.isFinite(response.json.expires_at)) {
          throw new Error("Unable to connect");
        }

        token = response.json.token;
        expires_at = response.json.expires_at * 1000;
        if (expires_at <= Date.now()) {
          throw new Error("Session has expired");
        }

        session = await this.send({ url: base_url + "/session", method: "GET", headers: { Authorization: `Bearer ${token}` }, throw: false });
      }

      if (session?.status !== 200 || typeof session.json.initialized !== "boolean") {
        throw new Error("Unable to connect");
      }

      if (generation === this.generation && !this.stopped) {
        this.token = token;
        this.expires_at = expires_at;
        this.retry_at = Date.now() + 30000;
        this.set_status("✅ Connected");
      }
    } catch {
      if (generation === this.generation && !this.stopped) {
        this.protocol_address = "";
        this.retry_at = Date.now() + 10000;
        this.set_status("Unable to connect. Retrying...");
      }
    } finally {
      if (this.active_generation === generation) {
        this.active_generation = null;
      }
    }
  }
}
