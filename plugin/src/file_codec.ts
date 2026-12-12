// ./plugin/src/file_codec.ts

import { Connection } from "./connection";
import { decode_text, from_base64, hash_bytes, to_base64, VaultCrypto } from "./crypto";
import { LocalStore } from "./local_store";
import { FileHeader, FileObject, FileState, FOLDER_DATA } from "./sync_types";
import { apply_patch, make_patch } from "./text_patch";



export class FileCodec {
  private connection: Connection;
  private store: LocalStore;
  private cipher: VaultCrypto;
  private version: number;
  private secret: string;
  private epoch: number;


  constructor(connection: Connection, store: LocalStore, cipher: VaultCrypto, epoch = 0) {
    this.connection = connection;
    this.store = store;
    this.cipher = cipher;
    this.version = connection.get_version();
    this.secret = connection.secret;
    this.epoch = epoch;
  }


  async fetch_object(revision: string): Promise<FileObject> {
    let object = await this.store.get<FileObject>("object-" + revision);
    if (!object) {
      const response = await this.connection.request("GET", "/objects/" + revision, undefined, this.version);
      if (response.status !== 200) {
        throw new Error("Unable to read a file revision");
      }

      object = response.json;
    }
    if (!object || (object.epoch ?? 0) !== this.epoch || object.v !== 1 || object.revision !== revision || typeof object.path !== "string" || typeof object.header !== "string" || typeof object.body !== "string" || !["snapshot", "patch", "delete"].includes(object.mode) || object.base !== null && typeof object.base !== "string") {
      throw new Error("Invalid file revision");
    }

    await this.store.set("object-" + revision, object);

    return object;
  }


  private async read_header(object: FileObject): Promise<FileHeader> {
    const header = JSON.parse(await this.cipher.unpack(object.header, this.context(object, "header"))) as FileHeader;
    if (!header || typeof header.path !== "string" || !header.path || header.path.startsWith("/") || header.path.includes("\\") || /[\x00-\x1f]/.test(header.path) || header.path.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error("Invalid file path");
    }
    if (!Number.isFinite(header.mtime) || typeof header.binary !== "boolean" || !Number.isInteger(header.depth) || header.depth < 0 || header.depth > 20 || typeof header.hash !== "string") {
      throw new Error("Invalid file metadata");
    }
    if (object.mode !== "delete" && !/^[a-f0-9]{64}$/.test(header.hash) || header.chunks !== undefined && typeof header.chunks !== "boolean") {
      throw new Error("Invalid file metadata");
    }
    if (header.folder !== undefined && typeof header.folder !== "boolean" || header.folder && (object.mode === "patch" || header.chunks || !header.binary || header.depth !== 0)) {
      throw new Error("Invalid folder metadata");
    }
    if (await this.cipher.path(header.path) !== object.path) {
      throw new Error("File path check failed");
    }

    return header;
  }


  context(object: FileObject, field: string): string {
    const context: unknown[] = [this.secret, object.v, object.path, object.revision, object.base, object.mode, field];
    if (this.epoch > 0) {
      context.push(this.epoch);
    }

    return JSON.stringify(context);
  }


  async decode(revision: string): Promise<FileState> {
    const loaded = new Set<string>();
    try {
      return await this.decode_revision(revision, loaded);
    } catch (error) {
      for (const id of loaded) {
        await this.store.set("object-" + id, undefined);
      }
      throw error;
    }
  }


  private async decode_revision(revision: string, loaded: Set<string>): Promise<FileState> {
    const chain: FileObject[] = [];
    loaded.add(revision);
    let object = await this.fetch_object(revision);
    const path = object.path;
    while (object.mode === "patch") {
      chain.push(object);
      if (!object.base || chain.length > 32) {
        throw new Error("Invalid patch chain");
      }

      if (loaded.has(object.base)) {
        throw new Error("Invalid patch chain");
      }

      loaded.add(object.base);
      object = await this.fetch_object(object.base);
      if (object.path !== path) {
        throw new Error("Patch path changed");
      }
    }

    let data: string | null = null;
    if (object.mode !== "delete") {
      data = await this.cipher.unpack(object.body, this.context(object, "body"));
    }

    let header = await this.read_header(object);
    if (header.chunks && data !== null) {
      const ids = JSON.parse(data) as string[];
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))) {
        throw new Error("Invalid file chunks");
      }

      const parts: Uint8Array<ArrayBuffer>[] = [];
      let length = 0;
      for (let index = 0; index < ids.length; index++) {
        const response = await this.connection.request("GET", "/chunks/" + ids[index], undefined, this.version);
        if (response.status !== 200 || await hash_bytes(new TextEncoder().encode(response.json.data)) !== ids[index]) {
          throw new Error("Chunk check failed");
        }

        const plain = await this.cipher.unpack(response.json.data, this.context(object, "chunk-" + index));
        const bytes = from_base64(plain);
        parts.push(bytes);
        length += bytes.length;
      }
      const bytes = new Uint8Array(length);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
      data = to_base64(bytes);
    }

    for (const patch of chain.reverse()) {
      if (data === null) {
        throw new Error("Patch base is missing");
      }

      const edits = JSON.parse(await this.cipher.unpack(patch.body, this.context(patch, "body")));
      const text = new TextDecoder("utf-8", { fatal: true }).decode(from_base64(data));
      data = to_base64(new TextEncoder().encode(apply_patch(text, edits)));
      header = await this.read_header(patch);
    }
    if (header.folder && data !== null && (data !== FOLDER_DATA || chain.length > 0)) {
      throw new Error("Invalid folder data");
    }
    const bytes = data === null ? null : header.folder ? new TextEncoder().encode(data) : from_base64(data);
    if (bytes !== null && await hash_bytes(bytes) !== header.hash) {
      throw new Error("File check failed");
    }
    if (data !== null && !header.binary) {
      new TextDecoder("utf-8", { fatal: true }).decode(from_base64(data));
    }

    return { revision, data, header };
  }


  async make_object(path: string, base: FileState | undefined, data: string | null, mtime: number): Promise<{ object: FileObject; state: FileState; source: string | null }> {
    const remote_path = await this.cipher.path(path);
    const folder = data === FOLDER_DATA || data === null && !!base?.header.folder;
    let binary = folder || (data?.length ?? 0) > 2 * 1024 * 1024 || !/\.(md|txt|json|css|js|ts|canvas|svg|csv|yaml|yml)$/i.test(path);
    if (!binary && data !== null) {
      binary = decode_text(data) === null;
    }
    const bytes = data === null ? null : folder ? new TextEncoder().encode(data) : from_base64(data);
    const header: FileHeader = { path, mtime, binary, hash: bytes === null ? "" : await hash_bytes(bytes), depth: 0 };
    if (folder) {
      header.folder = true;
    }
    let mode: FileObject["mode"] = data === null ? "delete" : "snapshot";
    let body = data ?? "";
    if (data !== null && base?.data && !binary && !base.header.binary && base.header.depth < 20) {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const patch = JSON.stringify(make_patch(decoder.decode(from_base64(base.data)), decoder.decode(from_base64(data))));
      if (patch.length < body.length) {
        mode = "patch";
        body = patch;
        header.depth = base.header.depth + 1;
      }
    }

    const object: FileObject = { v: 1, path: remote_path, revision: crypto.randomUUID(), base: base?.revision ?? null, mode, header: "", body: "" };
    if (this.epoch > 0) {
      object.epoch = this.epoch;
    }
    if (data !== null && body.length > 4 * 1024 * 1024) {
      const bytes = from_base64(data);
      const ids: string[] = [];
      for (let offset = 0; offset < bytes.length; offset += 1024 * 1024) {
        const part = to_base64(bytes.slice(offset, offset + 1024 * 1024));
        const encrypted = await this.cipher.pack(part, this.context(object, "chunk-" + ids.length));
        const id = await hash_bytes(new TextEncoder().encode(encrypted));
        const response = await this.connection.request("PUT", "/chunks/" + id, { data: encrypted, epoch: this.epoch }, this.version);
        if (response.status !== 200) {
          throw new Error("Unable to upload a chunk");
        }

        ids.push(id);
      }
      body = JSON.stringify(ids);
      header.chunks = true;
    }
    object.header = await this.cipher.pack(JSON.stringify(header), this.context(object, "header"));
    object.body = await this.cipher.pack(body, this.context(object, "body"));
    const state = { revision: object.revision, data, header };
    return { object, state, source: data };
  }
}
