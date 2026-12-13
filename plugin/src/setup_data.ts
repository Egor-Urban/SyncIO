// ./plugin/src/setup_data.ts

import { from_base64, to_base64 } from "./crypto";
import { read_policy } from "./sync_policy";
import { SyncPolicy } from "./sync_types";

const SETUP_PREFIX = "syncio://setup/v1/";
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SETUP_CONTEXT = new TextEncoder().encode("SyncIO setup link v1");



export function read_setup(value: unknown): SetupData {
  const data = value as Partial<SetupData> | null;
  if (!data || data.v !== 1 || typeof data.server !== "string" || typeof data.secret !== "string" || !data.secret || data.secret.length > 512 || typeof data.password !== "string" || !data.password || data.password.length > 1024 || typeof data.key !== "string" || data.key.length > 8192 || typeof data.vault_name !== "string" || !data.vault_name || data.vault_name.length > 255 || typeof data.encryption !== "boolean" || data.encryption && !data.key || typeof data.expires !== "number" || !Number.isSafeInteger(data.expires)) {
    throw new Error("Invalid setup link");
  }
  const server = new URL(data.server);
  if (!["http:", "https:"].includes(server.protocol) || server.origin !== data.server || server.username || server.password) {
    throw new Error("Invalid server address");
  }
  if (data.expires < Date.now() || data.expires > Date.now() + 6 * 60 * 1000) {
    throw new Error("Setup link has expired. Create a new link.");
  }
  const policy = read_policy(data.policy);
  for (const id of [...policy.plugins, ...policy.themes]) {
    if (!id || id.length > 255 || /[\\/\x00-\x1f]/.test(id) || id === "." || id === "..") {
      throw new Error("Invalid sync settings");
    }
  }

  return { v: 1, server: server.origin, secret: data.secret, password: data.password, key: data.key, vault_name: data.vault_name, encryption: data.encryption, policy, expires: data.expires };
}


async function setup_key(code: string, salt: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  code = code.trim().toUpperCase();
  if (code.length !== 6 || [...code].some((char) => !CODE_CHARS.includes(char))) {
    throw new Error("Enter the 6-character code from the other device.");
  }
  const source = await crypto.subtle.importKey("raw", new TextEncoder().encode(code), "PBKDF2", false, ["deriveKey"]);

  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: 600000, hash: "SHA-256" }, source, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}


export async function encode_setup(data: SetupData): Promise<{ link: string; code: string; expires: number }> {
  data = read_setup(data);
  const plain = new TextEncoder().encode(JSON.stringify(data));
  if (plain.length > 32768) {
    throw new Error("Setup settings are too large");
  }
  const random = crypto.getRandomValues(new Uint8Array(6));
  let code = "";
  for (const value of random) {
    code += CODE_CHARS[value % CODE_CHARS.length];
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await setup_key(code, salt);
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: SETUP_CONTEXT }, key, plain));
  plain.fill(0);
  const bytes = new Uint8Array(28 + cipher.length);
  bytes.set(salt);
  bytes.set(iv, 16);
  bytes.set(cipher, 28);
  const encoded = to_base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  return { link: SETUP_PREFIX + encoded, code, expires: data.expires };
}


export async function decode_setup(link: string, code: string): Promise<SetupData> {
  link = link.trim();
  if (!link.startsWith(SETUP_PREFIX) || link.length > 45000) {
    throw new Error("Paste a SyncIO setup link");
  }
  const encoded = link.slice(SETUP_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{60,44000}$/.test(encoded)) {
    throw new Error("Invalid setup link");
  }
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = from_base64(padded + "=".repeat((4 - padded.length % 4) % 4));
  const key = await setup_key(code, bytes.slice(0, 16));
  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(16, 28), additionalData: SETUP_CONTEXT }, key, bytes.slice(28)));
  } catch {
    throw new Error("Wrong code or damaged link. Try again.");
  }
  try {
    if (plain.length > 32768) {
      throw new Error("Setup settings are too large");
    }

    return read_setup(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)));
  } finally {
    plain.fill(0);
  }
}


export interface SetupData {
  v: 1;
  server: string;
  secret: string;
  password: string;
  key: string;
  vault_name: string;
  encryption: boolean;
  policy: SyncPolicy;
  expires: number;
}
