// ./plugin/src/setup_data.ts

import { from_base64, hash_bytes, to_base64 } from "./crypto";
import { read_policy } from "./sync_policy";
import { SyncPolicy } from "./sync_types";
import { check_transport } from "./network_policy";
import { is_relative_path } from "./path_map";

const SETUP_PREFIX = "syncio://setup/v2/";
const CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const SETUP_CONTEXT = new TextEncoder().encode("SyncIO setup link v2");



export function read_setup(value: unknown, check_expiry = false): SetupData {
  const data = value as Partial<SetupData> | null;
  if (!data || data.v !== 1 || typeof data.server !== "string" || typeof data.secret !== "string" || !data.secret || data.secret.length > 512 || typeof data.password !== "string" || !data.password || data.password.length > 1024 || typeof data.key !== "string" || data.key.length > 8192 || typeof data.vault_name !== "string" || !data.vault_name || data.vault_name.length > 255 || typeof data.encryption !== "boolean" || data.encryption && !data.key || typeof data.expires !== "number" || !Number.isSafeInteger(data.expires)) {
    throw new Error("Invalid setup link");
  }
  const server = check_transport(data.server);
  if (!["http:", "https:"].includes(server.protocol) || server.origin !== data.server || server.username || server.password) {
    throw new Error("Invalid server address");
  }
  if (check_expiry && (data.expires < Date.now() || data.expires > Date.now() + 6 * 60 * 1000)) {
    throw new Error("Setup link has expired. Create a new link.");
  }
  const policy = read_policy(data.policy);
  const data_context = data.data_context ?? data.secret;
  if (typeof data_context !== "string" || !data_context || data_context.length > 512) {
    throw new Error("Invalid vault context");
  }
  for (const id of [...policy.plugins, ...policy.themes]) {
    if (id.length > 255 || id.includes("/") || !is_relative_path(id)) {
      throw new Error("Invalid sync settings");
    }
  }

  return { v: 1, server: server.origin, secret: data.secret, data_context, password: data.password, key: data.key, vault_name: data.vault_name, encryption: data.encryption, policy, expires: data.expires };
}


function normalized_code(code: string): string {
  code = code.trim().toUpperCase();
  if (code.length !== 6 || [...code].some((char) => !CODE_CHARS.includes(char))) {
    throw new Error("Enter the 6-character code from the other device.");
  }

  return code;
}


function encode_bytes(bytes: Uint8Array): string {
  return to_base64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}


function decode_bytes(value: string, size?: number): Uint8Array<ArrayBuffer> {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 65000) {
    throw new Error("Invalid setup link");
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = from_base64(padded + "=".repeat((4 - padded.length % 4) % 4));
  if (size !== undefined && bytes.length !== size) {
    throw new Error("Invalid setup link");
  }

  return bytes;
}


async function setup_key(seed: Uint8Array<ArrayBuffer>, share: Uint8Array<ArrayBuffer>): Promise<CryptoKey> {
  const source = await crypto.subtle.importKey("raw", seed, "HKDF", false, ["deriveKey"]);

  return crypto.subtle.deriveKey({ name: "HKDF", salt: share, info: SETUP_CONTEXT, hash: "SHA-256" }, source, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}


export async function encode_setup(data: SetupData): Promise<{ link: string; code: string; expires: number; grant: SetupGrant }> {
  data = read_setup(data, true);
  const plain = new TextEncoder().encode(JSON.stringify(data));
  if (plain.length > 32768) {
    throw new Error("Setup settings are too large");
  }
  const random = crypto.getRandomValues(new Uint8Array(6));
  let code = "";
  for (const value of random) {
    code += CODE_CHARS[value % CODE_CHARS.length];
  }
  const id = Array.from(crypto.getRandomValues(new Uint8Array(32)), (value) => value.toString(16).padStart(2, "0")).join("");
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const share = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await setup_key(seed, share);
  const additionalData = new TextEncoder().encode(JSON.stringify(["syncio-setup-v2", data.server, id, data.expires]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, plain));
  plain.fill(0);
  const envelope = { v: 2, server: data.server, id, seed: encode_bytes(seed), iv: encode_bytes(iv), body: encode_bytes(cipher), expires: data.expires };
  const grant = { id, code_hash: await hash_bytes(new TextEncoder().encode(id + ":" + code)), share: encode_bytes(share), expires: Math.floor(data.expires / 1000) };
  const link = SETUP_PREFIX + encode_bytes(new TextEncoder().encode(JSON.stringify(envelope)));

  return { link, code, expires: data.expires, grant };
}


export async function decode_setup(link: string, code: string, redeem: (server: string, id: string, proof: string) => Promise<string>): Promise<SetupData> {
  link = link.trim();
  if (!link.startsWith(SETUP_PREFIX) || link.length > 65000) {
    throw new Error("Paste a new SyncIO setup link. Old links are no longer supported.");
  }
  code = normalized_code(code);
  const envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode_bytes(link.slice(SETUP_PREFIX.length)))) as SetupEnvelope;
  if (!envelope || envelope.v !== 2 || typeof envelope.server !== "string" || !/^[a-f0-9]{64}$/.test(envelope.id) || !Number.isSafeInteger(envelope.expires) || envelope.expires <= 0) {
    throw new Error("Setup link is not valid or has expired");
  }
  const server = check_transport(envelope.server);
  if (server.origin !== envelope.server) {
    throw new Error("Invalid server address");
  }
  const seed = decode_bytes(envelope.seed, 32);
  const iv = decode_bytes(envelope.iv, 12);
  const cipher = decode_bytes(envelope.body);
  const proof = await hash_bytes(new TextEncoder().encode(envelope.id + ":" + code));
  const share = decode_bytes(await redeem(server.origin, envelope.id, proof), 32);
  const key = await setup_key(seed, share);
  const additionalData = new TextEncoder().encode(JSON.stringify(["syncio-setup-v2", server.origin, envelope.id, envelope.expires]));
  let plain;
  try {
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData }, key, cipher));
  } catch {
    throw new Error("Setup link was changed. Create a new link.");
  }
  try {
    if (plain.length > 32768) {
      throw new Error("Setup settings are too large");
    }
    const data = read_setup(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plain)));
    if (data.server !== server.origin || data.expires !== envelope.expires) {
      throw new Error("Setup link was changed");
    }

    return data;
  } finally {
    plain.fill(0);
    share.fill(0);
    seed.fill(0);
  }
}


export interface SetupGrant {
  id: string;
  code_hash: string;
  share: string;
  expires: number;
}


interface SetupEnvelope {
  v: 2;
  server: string;
  id: string;
  seed: string;
  iv: string;
  body: string;
  expires: number;
}


export interface SetupData {
  v: 1;
  server: string;
  secret: string;
  data_context?: string;
  password: string;
  key: string;
  vault_name: string;
  encryption: boolean;
  policy: SyncPolicy;
  expires: number;
}
