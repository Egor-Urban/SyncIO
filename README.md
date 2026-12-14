# SyncIO

<p align="center">
  <img src="plugin/src/assets/syncio.svg" alt="SyncIO icon" width="180" height="180">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/SyncIO-1.0.4-a777f2" alt="SyncIO 1.0.4">
  <img src="https://img.shields.io/badge/Obsidian-1.11.4%2B-7c3aed" alt="Obsidian 1.11.4 or newer">
  <img src="https://img.shields.io/badge/Python-3.11%2B-3776ab" alt="Python 3.11 or newer">
  <img src="https://img.shields.io/badge/TypeScript-5.9.3-3178c6" alt="TypeScript 5.9.3">
  <img src="https://img.shields.io/badge/FastAPI-0.167.0-009688" alt="FastAPI 0.167.0">
  <img src="https://img.shields.io/badge/Uvicorn-0.56.0-4051b5" alt="Uvicorn 0.56.0">
</p>

<p align="center"><strong>SyncIO - Seamless by design</strong></p>

## About

SyncIO keeps your Obsidian vault in sync across your devices. You run your own server and keep control of your data.

Set it up once, then keep writing. SyncIO sends changes in the background. You can work offline and sync again when the connection is back.

- Sync notes, attachments, and empty folders.
- Choose which plugins, themes, and other settings to sync.
- Encrypt files on your device before upload.
- Move your connection settings to another device with an encrypted link.
- Keep conflict copies when two changes cannot be joined safely.

SyncIO runs while Obsidian is open and the plugin is active. A phone may pause Obsidian in the background. Sync continues when you open it again.

SyncIO is free. To sync, you need a self-hosted SyncIO server and a slot secret and password created by its operator. See [network use and privacy](#network-use-and-privacy) for the data sent to that server.

## Installation

Set up the server first. Then install the plugin on each device.

### 1. Install the server

Use Python 3.11 or newer. Copy the `server-1.0.4` folder from the build to your server. If using a [GitHub release](https://github.com/Egor-Urban/SyncIO/releases), extract the server archive first. The folder contains `requirements.txt` and a `server` folder with the code.

Open a terminal in `server-1.0.4` and run the following commands.

```bash
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
```

On Windows, use `python` instead of `python3`, and activate the environment with `.venv\Scripts\Activate.ps1` in PowerShell.

For access from the internet, use a domain and HTTPS. If Caddy runs on the same machine, create `server/config.json` with:

```json
{
  "host": "127.0.0.1",
  "port": 8000,
  "trusted_proxies": [
    "127.0.0.1/32"
  ],
  "allow_local_http": false
}
```

Add this to your Caddyfile. Replace `sync.example.com` with your domain:

```caddyfile
sync.example.com {
    reverse_proxy 127.0.0.1:8000
}
```

Point the domain to your server and allow Caddy to receive traffic on ports 80 and 443. Caddy manages the HTTPS certificate and forwards WebSocket connections. See the [Caddy guide](https://caddyserver.com/docs/quick-starts/reverse-proxy).

This example is for Caddy and SyncIO on the same machine, without containers. With Docker, use the actual backend address and trust only the proxy's address. Do not expose port 8000 or the database to the internet.

Start SyncIO from `server-1.0.4`.

```bash
python server/main.py
```

The server menu and logs appear in the same terminal. Choose **2. Create slot**, set a password, and save the secret shown on screen. Use a password with at least 12 characters. The secret is shown when it is created; the ID in the slot list is not the login secret.

A slot connects the devices for one vault. Use the same vault name on all devices in that slot.

For a local network test without HTTPS, use `host: "0.0.0.0"`, `allow_local_http: true`, and an empty `trusted_proxies` list. Connect with the server's private IP and port 8000. Keep this port inside your local network.

### 2. Install the plugin

You need Obsidian 1.11.4 or newer.

For a manual install:

1. Close Obsidian on the device.
2. Open your vault folder and create `.obsidian/plugins/syncio/` if it does not exist.
3. Copy `main.js`, `manifest.json`, and `styles.css` from `syncio-1.0.4` or the [GitHub release](https://github.com/Egor-Urban/SyncIO/releases) directly into the `syncio` folder.
4. Open Obsidian. In **Settings > Community plugins**, turn off Restricted mode and enable **SyncIO**.
5. Open **Settings > SyncIO**.

When SyncIO is available in the Community plugins store, you can also search for **SyncIO**, select **Install**, then **Enable**. See [Obsidian's plugin guide](https://obsidian.md/help/community-plugins).

### Build from source

You need Python 3.11 or newer and Node.js with npm. From the project root, run:

```bash
npm ci
npm test
python3 build.py
```

The script uses the version in the plugin manifest and creates:

```text
build/
  syncio-1.0.4/
  server-1.0.4/
```

The server build has no real configs, databases, logs, or caches. In the source checkout, install server dependencies with `python -m pip install -r server/requirements.txt` inside a Python virtual environment, then run `python server/main.py`.

## Plugin setup

Make a backup before the first sync. Changes and deletions also go to your other devices.

### Status

The small block at the top shows the connection and sync state:

| Color | Meaning |
| --- | --- |
| Yellow | Setup is missing, or the connection is not known yet. |
| Green | Connected. Read the text for the current sync state. |
| Red | A connection or sync problem needs attention. |

### Connection

| Field or button | What it does |
| --- | --- |
| IP | Enter your server's IP address or domain, such as `sync.example.com`. |
| Port | Leave blank to use `443`. Enter a value if your server listens on another port. |
| Secret | The slot secret created in the server menu. |
| Password | The password for that slot. |
| Check | Tests the connection and reads the server setup. It does not start the first sync. |

HTTPS is chosen automatically when it is available. Public addresses require HTTPS. A certificate error blocks the connection.

The address is saved in plugin settings. The secret and password use Obsidian SecretStorage. Sessions renew automatically, so you do not need to enter them every hour.

### Encryption

| Field or switch | What it does |
| --- | --- |
| Encryption | Encrypts file data and hides file paths on the server. Choose this before the first sync. |
| Encryption key | The key used to encrypt and read your vault data. It is separate from the slot password. |

Use a long, unique key with at least 16 characters, and keep a safe copy. The key cannot be restored by the server. Your local vault files stay readable on your device.

After setup, you can turn encryption on only when both the server and the current device have no synced files. This clears old deleted-file history. The settings do not offer a switch to turn it off for an encrypted vault.

When another device joins an encrypted vault, it needs the same key. SyncIO asks for it before sync. Existing local files are encrypted before upload. The key is saved in Obsidian SecretStorage.

### Sync settings

| Switch or list | What it does |
| --- | --- |
| Sync plugins | Syncs files, settings, enabled state, and external folders found in the selected plugins' saved settings. |
| Plugin list | Chooses which other plugin folders to sync. Install SyncIO on each device. |
| Sync themes | Allows sync for the themes selected below it. |
| Theme list | Chooses which theme folders to sync. |
| Sync other config files | Syncs the remaining Obsidian configuration files, such as hotkeys. Community plugin files, enablement, and theme files use their own switches. |

Notes, attachments, and folders sync without a separate switch. SyncIO skips `.git`, `.trash`, and `.DS_Store` outside the config folder. It also skips Obsidian workspace files and its own plugin folder.

SyncIO merges the enabled state of each selected plugin into the local list. Plugins outside the selection keep their local state. Reopen Obsidian if the updated plugin state or settings have not appeared yet. Use a version of SyncIO that supports plugin enablement sync on each device.

SyncIO looks for folder paths in JSON settings saved directly in each community plugin's folder. Referenced folders elsewhere in the vault's configuration folder are synced with the plugins that own them. Folders elsewhere in the vault already follow normal vault sync. A source folder needs to exist, or already have synced contents, for SyncIO to recognize it. Plugins that keep paths in another format or only in memory may need manual setup on each device.

For synced deletions, SyncIO uses Obsidian's deletion preference for files and folders that Obsidian recognizes. Files and empty folders that only the vault adapter can see go to the vault's local trash.

Sync choices are shared within the slot. The server menu cannot change these choices or turn encryption on or off.

### Start

Select **Start** when the connection, key, and sync choices are ready. If sync starts successfully, the settings window closes. If setup fails, it stays open so you can read the status.

SyncIO then runs in the background and starts again when you reopen Obsidian. There is no need to press Start each time.

## Transfer settings to another device

The **Transfer settings** section at the bottom is closed by default.

1. On the first device, open the section and select **Create link**. The device must be connected to the server.
2. Select **Select link**, then use your device's Copy action and send the link to the other device. Send the six-character code separately.
3. On the other device, open or create a vault with the same name. Install and enable SyncIO.
4. Open **Transfer settings > Import**, paste the link, and enter the code.

The import sets the address, secret, password, encryption key, and sync choices. It replaces that device's SyncIO setup and starts sync. When it works, the settings window closes.

The link works once, lasts five minutes, and allows five wrong code attempts. Both devices need access to the server for their part of the transfer. No camera is needed.

The server keeps only a random part of the transfer key for this short time. It does not receive the full link or the encryption key for your vault. Keep the link and code private.

## Server management

Run the server in a terminal to use its menu while it serves clients:

| Menu item | Action |
| --- | --- |
| 1. Show slots | Shows the vault name and internal ID for each slot. |
| 2. Create slot | Sets a password and creates a new random secret. |
| 3. Change password | Changes the slot password and closes its sessions. Enter the new password on each client. |
| 4. Delete slot | Deletes the slot and its server data. You must type `DELETE` to confirm. Local vault files are kept. |
| 5. New slot secret | Requires the current secret, creates a new one, and closes the slot's sessions. Files are kept. Enter the new secret on each client. |
| 0. Stop server | Stops the menu and the server. Ctrl+C also stops them. |

Slot changes take effect at once. They do not need a restart. Restart after changing `server/config.json`.

When started without an interactive terminal, SyncIO runs without the menu. Create your first slot in a terminal before running it as a service.

SQLite is used by default. Runtime files are created inside `server/data/`, and logs go to `server/logs/`. Keep these folders between server updates. Back up the full data folder while the server is stopped. If you use PostgreSQL, back up that database too.

Useful optional fields in `server/config.json`:

| Field | Default or use |
| --- | --- |
| `database_url` | Optional PostgreSQL connection URL. Without it, SyncIO uses SQLite. |
| `slot_quota_bytes` | 10 GiB of tracked storage per slot. |
| `slot_object_limit` | 100,000 stored file revisions per slot. |
| `history_days` | 30 days for old revision cleanup. |
| `history_versions` | Up to 20 recent revisions per file within that time. Current revisions and data needed to read them are kept. |

To move existing SQLite data to PostgreSQL, stop the server and make a backup first. Set `database_url` to an empty PostgreSQL database, then run `python server/migrate.py` before starting the server again. Keep the files in `server/data/`; the database migration does not move them.

Files larger than 256 MiB are not synced. Local files are kept. Sync and version history are not a full backup.

## Network use and privacy

The plugin connects to the SyncIO server you configure. It uses HTTPS for login and file sync and a WebSocket for change notifications. HTTP is available for local network testing. If you import a setup link, SyncIO contacts the server in that link to retrieve the temporary share needed to decrypt the link. SyncIO has no developer-operated telemetry service.

The server receives the slot secret and password for login. During sync it receives the vault name, a generated client ID, the device platform, selected sync settings, and changes to vault files. With vault encryption enabled, SyncIO encrypts file contents and sync settings and protects file paths on the device before upload. The server still sees the vault name, transfer sizes, timing, and client information. The vault encryption key stays on your devices.

The server operator controls storage, backups, and access to logs. Server logs record client IDs, platforms, IP addresses, login events, and file action counts for diagnostics. They omit file names, passwords, slot secrets, and vault encryption keys. Use a server you trust.

## Technical overview

| Part | Technology |
| --- | --- |
| Obsidian plugin | TypeScript, Obsidian API, and esbuild |
| Local sync state | IndexedDB, including pending work and file baselines |
| Network | HTTPS requests and WebSocket change notices |
| Server | Python, FastAPI, Uvicorn, and WebSockets |
| Storage | SQLite or PostgreSQL through psycopg, plus files on disk |
| Server menu | prompt_toolkit |
| Logs | PyLogger |
| Text changes | The `diff` library and three-way merge |
| Encryption | Web Crypto on the client |

SyncIO watches file events and groups short bursts of changes. It saves pending work locally, sends changes to the server, and reads remote changes using a saved position in the change list. WebSocket notices tell other active devices when to check for new work. Timed checks help when a connection is lost.

Text files can use line-based patches. Binary files are split into blocks, so a change can reuse blocks already on the server. Interrupted transfers can resume. Each write names its base revision, so two clients cannot silently replace the same revision. Clients try to merge text changes; if that is not safe, they save a conflict copy. Names that differ only by letter case get a suffix on devices that cannot store both names.

With encryption on, the client uses AES-256-GCM with a fresh random nonce for each encrypted value. PBKDF2-HMAC-SHA256 with 600,000 rounds derives keys from the vault key. HMAC-SHA256 protects path names. The server stores encrypted file data and cannot perform the text merge; the clients do it. The server can still see the vault name, data sizes, timing, and client information.

HTTPS protects the network connection, even when file encryption is off. Slot passwords use scrypt, sessions expire and renew, and the server limits login attempts, request sizes, and active connections. Use HTTPS and a strong vault key for private data. Encryption does not lock your local vault or isolate it from other Obsidian plugins.

## License

SyncIO is available under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES) for the licenses of bundled components.
