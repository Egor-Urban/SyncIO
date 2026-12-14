// ./plugin/tests/security.cjs

const fs = require("node:fs");
const os = require("node:os");
const vm = require("node:vm");
const path = require("node:path");
const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const esbuild = require("esbuild");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "syncio-security-"));
const modules = {};
class TestFile {}
for (const name of ["crypto", "setup_data", "network_policy", "text_patch", "block_transfer", "sync_policy", "server_data", "path_map", "vault_files", "connection", "settings_tab", "sync_engine"]) {
  const file = path.join(directory, name + ".cjs");
  esbuild.buildSync({ entryPoints: [path.join(__dirname, "../src/", name + ".ts")], outfile: file, bundle: true, format: "cjs", platform: "node", external: ["obsidian"], loader: { ".svg": "text" } });
  if (name === "vault_files") {
    modules[name] = load_with_obsidian(name, {
      TFile: TestFile, Platform: { isMobile: true }, requireApiVersion: () => true,
    });
  } else if (!["connection", "settings_tab", "sync_engine"].includes(name)) {
    modules[name] = require(file);
  }
}
after(() => fs.rmSync(directory, { recursive: true, force: true }));


function load_with_obsidian(name, obsidian) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(directory, name + ".cjs"), "utf8"), {
    module, require: () => obsidian, TextEncoder, TextDecoder, URL, Error, atob, btoa,
  });
  return module.exports;
}


function connection_fixture(handler) {
  const calls = [];
  const secrets = new Map();
  let saved = {};
  const plugin = { loadData: async () => saved, saveData: async (value) => { saved = value; }, app: { secretStorage: { getSecret: (key) => secrets.get(key) ?? null, setSecret: (key, value) => secrets.set(key, value), listSecrets: () => [...secrets.keys()] } } };
  const output = { exports: {} };
  const request = async (options) => {
    calls.push(options);

    return handler(options);
  };
  const context = { module: output, require: () => ({ Platform: {}, requestUrl: request }), crypto, Uint8Array, TextEncoder, TextDecoder, URL, Error, atob, btoa, window: { setTimeout, clearTimeout } };
  vm.runInNewContext(fs.readFileSync(path.join(directory, "connection.cjs"), "utf8"), context);

  return { connection: new output.exports.Connection(plugin), calls, saved: () => saved };
}


test("AES-GCM rejects changes and wrong keys, uses fresh nonces, keeps name case", async () => {
  const { VaultCrypto } = modules.crypto;
  const cipher = new VaultCrypto();
  const password = "a-long-test-vault-key";
  const data = await cipher.setup(password);
  assert.notEqual(await cipher.path("TEST"), await cipher.path("test"));
  const seen = new Set();
  for (let index = 0; index < 100; index++) {
    const packed = await cipher.pack("private text", "file-context");
    seen.add(packed);
    assert.equal(await cipher.unpack(packed, "file-context"), "private text");
  }
  assert.equal(seen.size, 100);
  const packed = await cipher.pack("private text", "file-context");
  await assert.rejects(cipher.unpack(packed, "other-context"));
  const bytes = modules.crypto.from_base64(packed);
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(cipher.unpack(modules.crypto.to_base64(bytes), "file-context"));
  await assert.rejects(new VaultCrypto().verify("a-wrong-test-vault-key", data));
  await assert.rejects(new VaultCrypto().setup("short"), /16 characters/);
});


test("public HTTP is rejected, local test addresses and HTTPS are accepted", () => {
  const { check_transport } = modules.network_policy;
  for (const url of ["http://8.8.8.8", "http://server.example", "http://127.0.0.1.evil.example", "http://localhost.evil.example"]) {
    assert.throws(() => check_transport(url), /HTTPS/);
  }
  for (const url of ["http://127.0.0.1:8000", "http://192.168.1.1:8000", "http://[::1]:8000", "https://server.example"]) {
    assert(check_transport(url));
  }
  assert.throws(() => check_transport("https://user:password@server.example"));
});


test("setup link needs an online key share; code, passwords and vault key stay out of the server grant", async () => {
  const data = { v: 1, server: "https://server.example", secret: "private-slot-secret", data_context: "private-slot-secret", password: "private-password", key: "private-vault-encryption-key", vault_name: "Main", encryption: true, policy: { plugins: ["calendar"], themes: [], configs: true, plugins_enabled: true, themes_enabled: false }, expires: Date.now() + 300000 };
  const { encode_setup, decode_setup } = modules.setup_data;
  const setup = await encode_setup(data);
  assert.match(setup.code, /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/);
  const grant = JSON.stringify(setup.grant);
  for (const hidden of [data.password, data.key, data.secret, setup.code, setup.link]) {
    assert(!grant.includes(hidden));
  }
  assert(!setup.link.includes(setup.grant.share));
  let requests = 0;
  const redeem = async (server, id, proof) => {
    requests++;
    assert.equal(server, data.server);
    assert.equal(id, setup.grant.id);
    if (proof !== setup.grant.code_hash) {
      throw new Error("Wrong code");
    }

    return setup.grant.share;
  };
  await assert.rejects(decode_setup(setup.link, "AAAAAA", redeem), /Wrong code/);
  assert.deepEqual(await decode_setup(setup.link, setup.code.toLowerCase(), redeem), data);
  assert.equal(requests, 2);
  await assert.rejects(decode_setup("syncio://setup/v1/old", setup.code, redeem), /Old links/);
  const envelope = JSON.parse(new TextDecoder().decode(Buffer.from(setup.link.split("/v2/")[1], "base64url")));
  const body = Buffer.from(envelope.body, "base64url");
  body[0] ^= 1;
  envelope.body = body.toString("base64url");
  const tampered = "syncio://setup/v2/" + Buffer.from(JSON.stringify(envelope)).toString("base64url");
  await assert.rejects(decode_setup(tampered, setup.code, redeem), /changed/);
});


test("text patches handle many edits in one pass and reject bad data", () => {
  const { make_patch, apply_patch } = modules.text_patch;
  assert.equal(apply_patch("a\nb\nc", make_patch("a\nb\nc", "A\nb\nC")), "A\nb\nC");
  const base = Array.from({ length: 20000 }, (_, index) => "line " + index).join("\n");
  const edits = Array.from({ length: 10000 }, (_, index) => ({ at: index * 2, remove: 1, insert: ["new " + index] }));
  const started = Date.now();
  const result = apply_patch(base, edits);
  assert(result.startsWith("new 0\nline 1\nnew 1"));
  assert(Date.now() - started < 2000);
  assert.throws(() => apply_patch("a", [{ at: 0, remove: 0, insert: [{}] }]), /Invalid patch/);
  assert.throws(() => apply_patch("a", [{ at: -1, remove: 0, insert: [] }]), /Invalid patch/);
});


test("oversized binary manifests are rejected before allocation or download", async () => {
  const { BlockTransfer } = modules.block_transfer;
  const transfer = new BlockTransfer({ get_version: () => 0, get_data_context: () => "slot" }, {}, {}, 0);
  await assert.rejects(transfer.download([], 2 ** 40), /Invalid block list/);
});


test("connection starts blank and uses port 443 until the user supplies another port", async () => {
  const fixture = connection_fixture(async () => ({ status: 404 }));
  const client = fixture.connection;
  await client.load();
  assert.equal(client.server_ip, "");
  assert.equal(client.server_port, "");
  assert.throws(() => client.base_url(), /Enter connection settings/);
  client.secret = "private-slot-secret";
  client.password = "private-server-password";
  await client.check_connection(true);
  assert.deepEqual(fixture.calls, []);

  await client.send({ url: "https://server.example/transfers/redeem", method: "POST" });
  assert(!("X-SyncIO-Client" in fixture.calls[0].headers));

  client.server_ip = "server.example";
  client.server_port = " ";
  await client.save_connection();
  await client.check_connection(true);
  assert.equal(fixture.calls[1].url, "https://server.example/session");
  assert.equal(client.base_url(), "https://server.example");

  client.server_port = "8443";
  await client.save_connection();
  await client.check_connection(true);
  assert.equal(fixture.calls.at(-1).url, "https://server.example:8443/session");
  client.stop();
});


test("first setup with no connection skips URL and local sync initialization", async () => {
  const { SyncEngine } = load_with_obsidian("sync_engine", { Modal: class {} });
  const { connection, calls } = connection_fixture(async () => { throw new Error("Unexpected request"); });
  await connection.load();
  const engine = new SyncEngine({ app: { vault: { adapter: {} } } }, connection);
  await engine.resume();
  assert.equal(engine.status, "Enter connection settings");
  await engine.start(false, "");
  assert.equal(engine.status, "Enter connection settings");
  assert.deepEqual(calls, []);
});


test("a successful connection check clears an earlier setup failure", async () => {
  const { SyncEngine } = load_with_obsidian("sync_engine", { Modal: class {} });
  const { connection } = connection_fixture(async () => { throw new Error("Unexpected request"); });
  const engine = new SyncEngine({ app: { vault: { adapter: {} } } }, connection);
  engine.set_status("Unable to connect");
  engine.prepare = async () => { engine.info = { initialized: false, encryption: false }; };
  await engine.refresh_info();
  assert.equal(engine.status, "Ready to start");
});


test("settings rerenders replace custom content even when Obsidian reuses the rows", () => {
  class Element {
    constructor(parent = null) {
      this.parent = parent;
      this.children = [];
    }

    createDiv() {
      const child = new Element(this);
      this.children.push(child);
      return child;
    }

    remove() {
      this.parent.children = this.parent.children.filter((child) => child !== this);
    }

    createEl() { return this.createDiv(); }
    empty() { this.children = []; }
    addClass() {}
    setAttribute() {}
    setText(value) { this.text = value; }
    addEventListener() {}
  }
  const { SyncIOSettingTab } = load_with_obsidian("settings_tab", {
    addIcon() {},
    Modal: class {},
    PluginSettingTab: class { containerEl = new Element(); },
    TextComponent: class {
      constructor(parent) { this.inputEl = parent.createDiv(); }
      setValue() { return this; }
      onChange() {}
    },
  });
  const connection = { status: "Unable to connect", server_ip: "", server_port: "" };
  const engine = { status: "Ready to set up", policy: {}, is_running: () => false };
  const tab = new SyncIOSettingTab({ app: {}, manifest: { id: "syncio" }, register() {} }, connection, engine);
  const row = () => ({ settingEl: new Element(), setClass() {} });
  const status_row = row();
  const address_row = row();
  const definitions = tab.getSettingDefinitions();
  const status_definition = definitions.find(({ name }) => name === "Connection status");
  const address_definition = definitions.find(({ heading }) => heading === "Connection").items[0];
  const old_status_cleanup = status_definition.render(status_row);
  const old_address_cleanup = address_definition.render(address_row);
  connection.status = "✅ Connected";
  engine.status = "Ready to start";
  status_definition.render(status_row);
  address_definition.render(address_row);
  old_status_cleanup();
  old_address_cleanup();
  assert.equal(status_row.settingEl.children.length, 1);
  const [title, detail] = status_row.settingEl.children[0].children[0].children;
  assert.equal(title.text, "Connected");
  engine.status = "Sync started";
  connection.on_status();
  assert.equal(detail.text, "Sync started");
  assert.equal(address_row.settingEl.children.length, 1);
  assert.equal(address_row.settingEl.children[0].children[0].children.length, 2);
});


test("legacy sync policies exclude SyncIO without removing other choices", () => {
  const { read_policy } = modules.sync_policy;
  const policy = read_policy({ plugins: ["syncio", "SyncIO", "calendar"], themes: ["syncio"], configs: true });
  assert.deepEqual(policy.plugins, ["calendar"]);
  assert.deepEqual(policy.themes, ["syncio"]);
  assert.equal(policy.plugins_enabled, true);
  assert.equal(read_policy({ plugins: ["SyncIO"], themes: [], configs: false }).plugins_enabled, false);
});


test("vault sync refuses SyncIO files even if an old policy explicitly includes them", () => {
  const { VaultFiles } = modules.vault_files;
  const plugin = { manifest: { id: "syncio", dir: ".obsidian/plugins/local-syncio" }, app: { vault: { configDir: ".obsidian" } } };
  const policy = { plugins: ["SyncIO", "local-syncio", "calendar"], plugins_enabled: true };
  const files = new VaultFiles(plugin, () => policy, {});
  assert.equal(files.allowed(".obsidian/plugins/SyncIO/main.js"), false);
  assert.equal(files.allowed(".obsidian/plugins/local-syncio/manifest.json"), false);
  assert.equal(files.allowed(".obsidian/plugins/calendar/main.js"), true);
});


test("plugin settings discover arbitrary local and remote asset folders independently of other configs", async () => {
  const { VaultFiles } = modules.vault_files;
  const config = ".mobile-config";
  const first = config + "/plugins/plugin-a";
  const second = config + "/plugins/plugin-b";
  const local_assets = config + "/assets/pack-a";
  const remote_assets = config + "/remote/pack-b";
  const unselected_assets = local_assets + "/private";
  const folders = ["", config, config + "/plugins", first, second, config + "/assets", local_assets, unselected_assets, config + "/themes"];
  const disk = new Map([
    [first + "/data.json", JSON.stringify({ profile: { assetPaths: [local_assets, "../escape", "/tmp/assets", config + "/themes"] }, title: "assets" })],
    [second + "/preferences.json", JSON.stringify({ libraryFolder: "assets/pack-a/private" })],
    [second + "/manifest.json", JSON.stringify({ assetFolder: "assets" })],
    [local_assets + "/first.svg", ""],
    [unselected_assets + "/private.svg", ""],
  ]);
  const parent = (entry) => path.posix.dirname(entry) === "." ? "" : path.posix.dirname(entry);
  const adapter = {
    exists: async (name) => folders.includes(name) || disk.has(name),
    stat: async (name) => folders.includes(name) ? { type: "folder" } : disk.has(name) ? { type: "file", size: disk.get(name).length } : null,
    read: async (name) => disk.get(name),
    list: async (name) => ({
      folders: folders.filter((entry) => entry && parent(entry) === name),
      files: [...disk.keys()].filter((entry) => parent(entry) === name),
    }),
  };
  const plugin = { manifest: { id: "syncio" }, app: { vault: { configDir: config, adapter } } };
  const policy = { plugins: ["plugin-a", "syncio"], plugins_enabled: true, configs: false, themes: [], themes_enabled: false };
  const files = new VaultFiles(plugin, () => policy, { to_remote: (name) => name });
  const remote = [{ path: first + "/settings.json", text: JSON.stringify({ assetDirectory: remote_assets }) }];
  assert.equal(await files.plugin_folders.refresh(remote, [remote_assets + "/received.svg"]), true);
  assert.equal(await files.plugin_folders.refresh(remote, [remote_assets + "/received.svg"]), false);
  const activation = config + "/plugins/syncio/enabled/plugin-a.json";
  assert.deepEqual(Array.from(files.plugin_states()), [activation]);
  assert.equal(files.allowed(activation), true);
  assert.equal(files.allowed(first + "/data.json"), true);
  assert.equal(files.allowed(local_assets + "/first.svg"), true);
  assert.equal(files.allowed(remote_assets + "/received.svg"), true);
  assert.equal(files.allowed(unselected_assets + "/private.svg"), false);
  assert.equal(files.allowed(config + "/assets/unrelated.svg"), false);
  assert.equal(files.allowed(config + "/themes/example/theme.css"), false);
  const scanned = Array.from(await files.scan());
  assert(scanned.includes(local_assets + "/first.svg"));
  assert(!scanned.includes(unselected_assets + "/private.svg"));
  assert.equal(files.allowed(config + "/community-plugins.json"), false);
  assert.equal(files.allowed(config + "/plugins/syncio/data.json"), false);
  assert.equal(files.allowed(config + "/hotkeys.json"), false);
  policy.configs = true;
  policy.plugins_enabled = false;
  assert.equal(files.allowed(activation), false);
  assert.equal(files.allowed(first + "/data.json"), false);
  assert.equal(files.allowed(local_assets + "/first.svg"), false);
  assert.equal(files.allowed(remote_assets + "/received.svg"), false);
  assert.equal(files.allowed(config + "/community-plugins.json"), false);
  assert.equal(files.allowed(config + "/hotkeys.json"), true);
});


test("sync discovers a remote plugin folder before its settings or assets have been downloaded", async () => {
  const { SyncEngine } = load_with_obsidian("sync_engine", { Modal: class {} });
  const { connection } = connection_fixture(async () => { throw new Error("Unexpected request"); });
  const vault = { configDir: ".obsidian", adapter: { exists: async () => false, stat: async () => null } };
  const engine = new SyncEngine({ manifest: { id: "syncio" }, app: { vault } }, connection);
  engine.policy = { plugins: ["plugin-a"], plugins_enabled: true, configs: false };
  const settings = ".obsidian/plugins/plugin-a/options.json";
  const folder = ".obsidian/media/custom-pack";
  engine.remote_states[settings] = { revision: "settings", data: "pending", header: {} };
  engine.remote_states[folder] = { revision: "folder", data: "pending", header: { folder: true } };
  engine.incoming.set(settings, "settings");
  engine.codec.decode = async (revision) => {
    assert.equal(revision, "settings");
    return { revision, data: btoa(JSON.stringify({ customFolder: folder })), header: {} };
  };
  await engine.refresh_plugin_folders();
  assert.equal(engine.files.allowed(folder + "/image.svg"), true);
  assert.equal(engine.files.allowed(".obsidian/media/other/image.svg"), false);
});


test("synced enablement waits for compatible plugin files and preserves unrelated local entries", async () => {
  const { VaultFiles } = modules.vault_files;
  const config = ".obsidian";
  const id = "obsidian-icon-folder";
  const list = config + "/community-plugins.json";
  const manifest = config + "/plugins/" + id + "/manifest.json";
  const script = config + "/plugins/" + id + "/main.js";
  const disk = new Map([[list, JSON.stringify(["syncio", "local-plugin"])]]);
  const adapter = {
    stat: async (path) => disk.has(path) ? { type: "file", mtime: 1 } : null,
    exists: async (path) => disk.has(path),
    read: async (path) => disk.get(path),
    process: async (path, update) => { disk.set(path, update(disk.get(path))); },
  };
  const plugin = { manifest: { id: "syncio" }, app: { vault: { configDir: config, adapter } } };
  const policy = { plugins: [id], plugins_enabled: true, configs: false };
  const files = new VaultFiles(plugin, () => policy, {});
  const [path] = files.plugin_states();
  const on = { data: btoa("true") };
  const off = { data: btoa("false") };
  assert.equal(await files.apply_local(path, null, on), false);
  disk.set(manifest, JSON.stringify({ id, isDesktopOnly: true }));
  disk.set(script, "");
  assert.equal(await files.read_local(path), null);
  disk.set(manifest, JSON.stringify({ id, isDesktopOnly: false }));
  assert.equal((await files.read_local(path)).data, off.data);
  assert.equal(await files.apply_local(path, off.data, on), true);
  assert.deepEqual(JSON.parse(disk.get(list)), ["syncio", "local-plugin", id]);
  assert.equal(await files.apply_local(path, on.data, off), true);
  assert.deepEqual(JSON.parse(disk.get(list)), ["syncio", "local-plugin"]);
  assert.equal(disk.has(path), false);
});


test("first sync follows remote plugin activation instead of uploading the local disabled default", async () => {
  const { SyncEngine } = load_with_obsidian("sync_engine", { Modal: class {} });
  const { connection } = connection_fixture(async () => { throw new Error("Unexpected request"); });
  const engine = new SyncEngine({ app: { vault: { adapter: {} } } }, connection);
  const path = ".obsidian/plugins/syncio/enabled/obsidian-icon-folder.json";
  const local = { data: btoa("false"), mtime: 5 };
  const remote = { revision: "remote", protocol: 2, data: btoa("true"), header: { mtime: 1 } };
  engine.files = {
    allowed: () => true, is_plugin_state: () => true,
    read_local: async () => local,
    apply_local: async (target, before, state) => {
      assert.equal(target, path);
      assert.equal(before, local.data);
      assert.equal(state.data, remote.data);
      local.data = state.data;
      return true;
    },
  };
  await engine.sync_path(path, remote);
  assert.equal(engine.baselines[path].revision, "remote");
  assert.equal(local.data, remote.data);
});


test("sync validates server data and preserves support for slots without protocol metadata", () => {
  const { read_slot, read_settings, read_snapshot, read_changes } = modules.server_data;
  assert.equal(read_slot({ initialized: false, encryption: false }).vault_name, null);
  assert.throws(() => read_slot({ initialized: true, encryption: false }), /Invalid server vault settings/);
  assert.throws(() => read_settings({ revision: 1, data: { policy: 123 } }), /Invalid sync settings/);
  assert.throws(() => read_snapshot({ cursor: 9, entries: [null] }), /Invalid server snapshot/);
  assert.throws(() => read_changes([{ cursor: 10, path: "note", revision: "a" }, { cursor: 10, path: "note", revision: "b" }], 9), /Invalid change log/);
  assert.deepEqual(read_changes([{ cursor: 10, path: "note", revision: "a" }], 9), [{ cursor: 10, path: "note", revision: "a" }]);
});


test("relative sync paths reject ASCII controls and invalid segments", () => {
  const { is_relative_path } = modules.path_map;
  assert.equal(is_relative_path("notes/Заметка.md"), true);
  for (const invalid of ["../note", "/note", "notes//note", "notes\\note", "notes/no\u0000te", "notes/no\u001fte"]) {
    assert.equal(is_relative_path(invalid), false);
  }
});


test("synced deletion uses Obsidian's preference and does not acknowledge a refused deletion", async () => {
  const { VaultFiles } = modules.vault_files;
  const file = new TestFile();
  file.path = "note.md";
  let present = true;
  let remove = false;
  const seen = [];
  const app = {
    vault: {
      configDir: ".obsidian",
      getAbstractFileByPath: () => file,
      adapter: { exists: async () => present },
    },
    fileManager: {
      trashFile: async (target) => {
        seen.push(target);
        if (remove) {
          present = false;
          return; // Obsidian 1.11.4 returns void.
        }
        return false;
      },
    },
  };
  const paths = { to_local: (value) => value, owns: () => true, exact_exists: async () => present };
  const vault = new VaultFiles({ app, manifest: { id: "syncio" } }, () => ({}), paths);
  vault.read_local = async () => (present ? { data: "original" } : null);
  await assert.rejects(vault.apply_local(file.path, "original", { data: null }), /Unable to move/);
  assert.equal(present, true);
  remove = true;
  assert.equal(await vault.apply_local(file.path, "original", { data: null }), true);
  assert.deepEqual(seen, [file, file]);
});


test("connection never sends credentials over public HTTP or after a certificate error", async () => {
  for (const [host, message] of [["public.example", "network unavailable"], ["192.168.1.10", "ERR_CERT_AUTHORITY_INVALID"]]) {
    const fixture = connection_fixture(async () => { throw new Error(message); });
    const client = fixture.connection;
    await client.load();
    client.server_ip = host;
    client.secret = "private-slot-secret";
    client.password = "private-server-password";
    await client.save_connection();
    await client.check_connection(true);
    assert.notEqual(client.status, "✅ Connected");
    assert(fixture.calls.length > 0);
    assert(fixture.calls.every((call) => call.url.startsWith("https:")));
    assert(!fixture.calls.some((call) => call.method === "POST"));
    assert(!JSON.stringify(fixture.saved()).includes(client.password));
    assert(!JSON.stringify(fixture.saved()).includes(client.secret));
    client.stop();
  }
});


test("data context is pinned and secrets are kept out of plugin settings", async () => {
  let data_context = "private-data-context";
  const fixture = connection_fixture(async (options) => {
    if (options.method === "POST") {
      return { status: 200, json: { token: "private-token", expires_at: Math.floor(Date.now() / 1000) + 3600 } };
    }

    return { status: 200, json: { initialized: true, data_context } };
  });
  const client = fixture.connection;
  await client.load();
  client.server_ip = "server.example";
  client.secret = "private-slot-secret";
  client.password = "private-server-password";
  await client.save_connection();
  await Promise.all([client.check_connection(true), client.check_connection(true)]);
  assert.equal(client.status, "✅ Connected");
  assert.equal(fixture.calls.filter((call) => call.method === "POST").length, 1);
  assert.equal(client.get_data_context(), data_context);
  const hash = fixture.saved().context_hash;
  data_context = "changed-data-context";
  await client.check_connection(true);
  assert.notEqual(client.status, "✅ Connected");
  assert.equal(fixture.saved().context_hash, hash);
  for (const hidden of [client.password, client.secret, "private-token", "private-data-context"]) {
    assert(!JSON.stringify(fixture.saved()).includes(hidden));
  }
  client.stop();
});


test("trusted encrypted setup rejects an unencrypted server response", async () => {
  const fixture = connection_fixture(async (options) => {
    if (options.method === "POST") {
      return { status: 200, json: { token: "private-token", expires_at: Math.floor(Date.now() / 1000) + 3600 } };
    }

    return { status: 200, json: { initialized: true, encryption: false, data_context: "stable-vault-context" } };
  });
  const client = fixture.connection;
  await client.load();
  await client.use_settings("https://server.example", "private-slot-secret", "private-server-password", "stable-vault-context", true);
  await client.check_connection(true);
  assert.notEqual(client.status, "✅ Connected");
  assert.equal(client.get_token(), "");
  assert(client.encryption_required());
  assert(!JSON.stringify(fixture.saved()).includes("stable-vault-context"));
  client.stop();
});
