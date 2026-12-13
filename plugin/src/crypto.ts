// ./plugin/src/crypto.ts

import { SlotInfo } from "./sync_types";



export function to_base64(bytes: Uint8Array): string {
  let value = "";
  for (let index = 0; index < bytes.length; index += 8192) {
    value += String.fromCharCode(...bytes.subarray(index, index + 8192));
  }

  return btoa(value);
}


export function from_base64(value: string): Uint8Array<ArrayBuffer> {
  const text = atob(value);
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < text.length; index++) {
    bytes[index] = text.charCodeAt(index);
  }

  return bytes;
}


export function decode_text(data: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(from_base64(data));
  } catch {
    return null;
  }
}


export async function hash_bytes(data: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", data));

  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}


export class VaultCrypto {
  private key: CryptoKey | null = null;
  private path_key: CryptoKey | null = null;


  async unlock(password: string, salt: string): Promise<void> {
    const source = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: from_base64(salt), iterations: 600000, hash: "SHA-256" }, source, 512);
    this.key = await crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);
    this.path_key = await crypto.subtle.importKey("raw", bits.slice(32), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  }


  async setup(password: string): Promise<NonNullable<SlotInfo["crypto"]>> {
    if (password.length < 16) {
      throw new Error("Use an encryption key with at least 16 characters.");
    }
    const salt = to_base64(crypto.getRandomValues(new Uint8Array(16)));
    await this.unlock(password, salt);
    const check = await this.pack("SyncIO key check v1", "key-check");

    return { salt, check };
  }


  async verify(password: string, data: NonNullable<SlotInfo["crypto"]>): Promise<void> {
    await this.unlock(password, data.salt);
    if (await this.unpack(data.check, "key-check") !== "SyncIO key check v1") {
      throw new Error("Wrong encryption key");
    }
  }


  async path(path: string): Promise<string> {
    if (!this.path_key) {
      return path;
    }

    const parts = path.split("/");
    const result = [];
    for (let index = 0; index < parts.length; index++) {
      const input = new TextEncoder().encode(parts.slice(0, index + 1).join("/"));
      const token = new Uint8Array(await crypto.subtle.sign("HMAC", this.path_key, input));
      result.push(Array.from(token, (byte) => byte.toString(16).padStart(2, "0")).join(""));
    }

    return result.join("/");
  }


  async pack(value: string, context: string): Promise<string> {
    const bytes = new TextEncoder().encode(value);
    if (!this.key) {
      return to_base64(bytes);
    }

    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const options = { name: "AES-GCM", iv: nonce, additionalData: new TextEncoder().encode(context) };
    const encrypted = new Uint8Array(await crypto.subtle.encrypt(options, this.key, bytes));
    const result = new Uint8Array(12 + encrypted.length);
    result.set(nonce);
    result.set(encrypted, 12);

    return to_base64(result);
  }


  async unpack(value: string, context: string): Promise<string> {
    const bytes = from_base64(value);
    if (!this.key) {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }

    const options = { name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(context) };
    const plain = await crypto.subtle.decrypt(options, this.key, bytes.slice(12));

    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  }
}
