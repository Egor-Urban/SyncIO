// ./plugin/src/connection.ts

import { Plugin, requestUrl } from "obsidian";



export class Connection {
  private plugin: Plugin;
  server_ip = "127.0.0.1";
  server_port = "8000";
  secret = "";
  password = "";
  status = "Enter connection settings";
  private secret_id = "";
  private password_id = "";
  private token = "";
  private expires_at = 0;
  private generation = 0;
  private active_generation: number | null = null;
  private stopped = false;
  private retry_at = 0;
  private save_queue = Promise.resolve();
  on_status: ((value: string) => void) | null = null;


  constructor(plugin: Plugin) {
    this.plugin = plugin;
  }


  async load(): Promise<void> {
    const saved = await this.plugin.loadData();
    this.server_ip = saved?.server_ip ?? this.server_ip;
    this.server_port = saved?.server_port ?? this.server_port;
    this.secret_id = saved?.secret_id ?? `syncio-${crypto.randomUUID()}-secret`;
    this.password_id = saved?.password_id ?? `syncio-${crypto.randomUUID()}-password`;
    this.secret = this.plugin.app.secretStorage.getSecret(this.secret_id) ?? "";
    this.password = this.plugin.app.secretStorage.getSecret(this.password_id) ?? "";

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


  async save_connection(): Promise<void> {
    this.generation += 1;
    this.token = "";
    this.expires_at = 0;
    this.retry_at = Date.now() + 1000;
    this.set_status("Settings changed");
    try {
      this.plugin.app.secretStorage.setSecret(this.secret_id, this.secret);
      this.plugin.app.secretStorage.setSecret(this.password_id, this.password);
      const settings = { server_ip: this.server_ip, server_port: this.server_port, secret_id: this.secret_id, password_id: this.password_id };
      this.save_queue = this.save_queue.catch(() => {}).then(() => this.plugin.saveData(settings));
      await this.save_queue;
    } catch {
      this.set_status("Unable to save settings");
    }
  }


  async check_connection(force = false): Promise<void> {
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

      const base_url = new URL(`http://${address}:${port}`).origin;
      let token = this.token;
      let expires_at = this.expires_at;
      let session = null;
      if (token && expires_at > Date.now() + 60000) {
        session = await requestUrl({ url: base_url + "/session", method: "GET", headers: { Authorization: `Bearer ${token}` }, throw: false });
        if (session.status !== 200) {
          token = "";
        }
      } else {
        token = "";
      }

      if (!token) {
        const body = JSON.stringify({ secret, password });
        const response = await requestUrl({ url: base_url + "/session", method: "POST", contentType: "application/json", body, throw: false });
        if (response.status !== 200 || typeof response.json.token !== "string" || !response.json.token || !Number.isFinite(response.json.expires_at)) {
          throw new Error("Unable to connect");
        }

        token = response.json.token;
        expires_at = response.json.expires_at * 1000;
        if (expires_at <= Date.now()) {
          throw new Error("Session has expired");
        }

        session = await requestUrl({ url: base_url + "/session", method: "GET", headers: { Authorization: `Bearer ${token}` }, throw: false });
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
