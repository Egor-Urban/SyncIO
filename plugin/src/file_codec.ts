// ./plugin/src/file_codec.ts

import { Connection } from "./connection";
import { decode_text, from_base64, hash_bytes, to_base64, VaultCrypto } from "./crypto";
import { LocalStore } from "./local_store";
import { BlockInfo, FileHeader, FileObject, FileState, FOLDER_DATA, MAX_FILE_SIZE } from "./sync_types";
import { BlockTransfer } from "./block_transfer";
import { apply_patch, make_patch } from "./text_patch";
import { is_relative_path } from "./path_map";
import { as_record, is_list, is_natural, null_record } from "./validation";


function is_chunk_id(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}



export class FileCodec {
  private connection: Connection;
  private store: LocalStore;
  private cipher: VaultCrypto;
  private version: number;
  private secret: string;
  private epoch: number;
  private protocol: number;
  private bulk = true;
  blocks: BlockTransfer;


  constructor(connection: Connection, store: LocalStore, cipher: VaultCrypto, epoch = 0, protocol = 1) {
    this.connection = connection;
    this.store = store;
    this.cipher = cipher;
    this.version = connection.get_version();
    this.secret = connection.get_data_context();
    this.epoch = epoch;
    this.protocol = protocol;
    this.blocks = new BlockTransfer(connection, store, cipher, epoch);
  }


  async fetch_object(revision: string): Promise<FileObject> {
    const cached = await this.store.get<unknown>("object-" + revision);
    let value = cached;
    if (!value) {
      const response = await this.connection.request("GET", "/objects/" + revision, undefined, this.version);
      if (response.status !== 200) {
        throw new Error("Unable to read a file revision");
      }

      value = response.json;
    }
    const object = this.read_object(value);
    if (object.revision !== revision) {
      throw new Error("Invalid file revision");
    }
    if (!cached) {
      await this.store.set("object-" + revision, object);
    }

    return object;
  }


  private read_object(value: unknown): FileObject {
    const object = as_record(value);
    if (!object || (object.epoch != null && !is_natural(object.epoch)) || (object.epoch ?? 0) !== this.epoch ||
      (object.v !== 1 && object.v !== 2) || typeof object.revision !== "string" || typeof object.path !== "string" ||
      typeof object.header !== "string" || typeof object.body !== "string" ||
      (object.mode !== "snapshot" && object.mode !== "patch" && object.mode !== "delete") ||
      (object.base !== null && typeof object.base !== "string")) {
      throw new Error("Invalid file revision");
    }
    const chunks = is_list(object.chunks) && object.chunks.length <= 8192 && object.chunks.every(is_chunk_id) ? object.chunks : undefined;
    if (object.v === 2 && !chunks) {
      throw new Error("Invalid block list");
    }

    return {
      epoch: object.epoch ?? undefined, v: object.v, path: object.path, revision: object.revision,
      base: object.base, mode: object.mode, header: object.header, body: object.body, chunks,
    };
  }


  async preload(revisions: string[]): Promise<void> {
    if (this.protocol < 2 || !this.bulk || revisions.length < 2) {
      return;
    }

    let remaining = [...new Set(revisions)];
    while (remaining.length) {
      const requested = remaining.slice(0, 64);
      const response = await this.connection.request("POST", "/objects/read", { revisions: requested }, this.version);
      if (response.status === 404) {
        this.bulk = false;

        return;
      }
      const objects = response.status === 200 ? response.json : undefined;
      if (!is_list(objects) || !objects.length || objects.length > requested.length) {
        throw new Error("Unable to read file revisions");
      }

      const received = new Set<string>();
      const saved = null_record<FileObject>();
      for (const value of objects) {
        const object = this.read_object(value);
        if (!requested.includes(object.revision) || received.has(object.revision)) {
          throw new Error("Invalid file revision");
        }
        received.add(object.revision);
        saved["object-" + object.revision] = object;
      }
      await this.store.set_many(saved);
      remaining = remaining.filter((revision) => !received.has(revision));
    }
  }


  private async read_header(object: FileObject): Promise<FileHeader> {
    const header = as_record(JSON.parse(await this.cipher.unpack(object.header, this.context(object, "header"))));
    if (typeof header?.path !== "string" || !is_relative_path(header.path)) {
      throw new Error("Invalid file path");
    }
    if (typeof header.mtime !== "number" || !Number.isFinite(header.mtime) || typeof header.binary !== "boolean" || !is_natural(header.depth) || header.depth > 20 || typeof header.hash !== "string") {
      throw new Error("Invalid file metadata");
    }
    if (object.mode !== "delete" && !/^[a-f0-9]{64}$/.test(header.hash) || header.chunks !== undefined && typeof header.chunks !== "boolean") {
      throw new Error("Invalid file metadata");
    }
    if (header.folder !== undefined && typeof header.folder !== "boolean" || header.folder && (object.mode === "patch" || header.chunks || !header.binary || header.depth !== 0)) {
      throw new Error("Invalid folder metadata");
    }
    const size = is_natural(header.size) ? header.size : undefined;
    if (header.block_format !== undefined && (header.block_format !== 1 || object.v !== 2 || !header.chunks || size === undefined)) {
      throw new Error("Invalid block metadata");
    }
    if (await this.cipher.path(header.path) !== object.path) {
      throw new Error("File path check failed");
    }

    return {
      path: header.path, mtime: header.mtime, hash: header.hash, binary: header.binary, depth: header.depth,
      chunks: header.chunks, folder: header.folder, block_format: header.block_format, size,
    };
  }


  context(object: FileObject, field: string): string {
    const context: unknown[] = [this.secret, object.v, object.path, object.revision, object.base, object.mode, field];
    if (this.epoch > 0) {
      context.push(this.epoch);
    }
    if (object.v === 2) {
      context.push(object.chunks);
    }

    return JSON.stringify(context);
  }


  async header(revision: string): Promise<FileHeader> {
    try {
      return await this.read_header(await this.fetch_object(revision));
    } catch (error) {
      await this.store.set("object-" + revision, undefined);
      throw error;
    }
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
    const protocol = object.v;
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
      const manifest: unknown = JSON.parse(data);
      if (header.block_format === 1) {
        if (!is_list(manifest) || manifest.length !== object.chunks?.length || header.size === undefined) {
          throw new Error("Block list check failed");
        }
        const blocks: BlockInfo[] = manifest.map((value, index) => {
          const block = as_record(value);
          if (!is_chunk_id(block?.id) || block.id !== object.chunks?.[index] ||
            typeof block.key !== "string" || !is_chunk_id(block.hash) || !is_natural(block.size)) {
            throw new Error("Block list check failed");
          }

          return { id: block.id, key: block.key, hash: block.hash, size: block.size };
        });

        data = to_base64(await this.blocks.download(blocks, header.size));
      } else {
        const ids = manifest;
        if (!is_list(ids) || ids.length > MAX_FILE_SIZE / (1024 * 1024) || !ids.every(is_chunk_id)) {
          throw new Error("Invalid file chunks");
        }

        const bytes = new Uint8Array(ids.length * 1024 * 1024);
        let length = 0;
        for (let index = 0; index < ids.length; index++) {
          const response = await this.connection.request("GET", "/chunks/" + ids[index], undefined, this.version);
          const chunk = response.status === 200 ? as_record(response.json)?.data : undefined;
          if (typeof chunk !== "string" || await hash_bytes(new TextEncoder().encode(chunk)) !== ids[index]) {
            throw new Error("Chunk check failed");
          }

          const plain = await this.cipher.unpack(chunk, this.context(object, "chunk-" + index));
          const part = from_base64(plain);
          if (part.length > 1024 * 1024) {
            throw new Error("Invalid file chunk size");
          }
          bytes.set(part, length);
          length += part.length;
        }
        data = to_base64(bytes.subarray(0, length));
      }
    }

    for (const patch of chain.reverse()) {
      if (data === null) {
        throw new Error("Patch base is missing");
      }

      const edits: unknown = JSON.parse(await this.cipher.unpack(patch.body, this.context(patch, "body")));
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

    return { revision, data, header, protocol };
  }


  async make_object(path: string, base: FileState | undefined, data: string | null, mtime: number, snapshot = false): Promise<{ object: FileObject; state: FileState; source: string | null }> {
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
    if (!snapshot && !(this.protocol >= 2 && (base?.protocol ?? 1) < 2) && data !== null && base?.data && !binary && !base.header.binary && base.header.depth < 20) {
      const decoder = new TextDecoder("utf-8", { fatal: true });
      const patch = JSON.stringify(make_patch(decoder.decode(from_base64(base.data)), decoder.decode(from_base64(data))));
      if (patch.length < body.length) {
        mode = "patch";
        body = patch;
        header.depth = base.header.depth + 1;
      }
    }

    const object: FileObject = { v: this.protocol >= 2 ? 2 : 1, path: remote_path, revision: crypto.randomUUID(), base: base?.revision ?? null, mode, header: "", body: "" };
    if (object.v === 2) {
      object.chunks = [];
    }
    if (this.epoch > 0) {
      object.epoch = this.epoch;
    }
    if (data !== null && body.length > 4 * 1024 * 1024) {
      if (object.v === 2) {
        const blocks = await this.blocks.upload(bytes!);
        object.chunks = blocks.map((block) => block.id);
        header.block_format = 1;
        header.size = bytes!.length;
        body = JSON.stringify(blocks);
      } else {
        const ids: string[] = [];
        for (let offset = 0; offset < bytes!.length; offset += 1024 * 1024) {
          const part = to_base64(bytes!.subarray(offset, offset + 1024 * 1024));
          const encrypted = await this.cipher.pack(part, this.context(object, "chunk-" + ids.length));
          const id = await hash_bytes(new TextEncoder().encode(encrypted));
          const response = await this.connection.request("PUT", "/chunks/" + id, { data: encrypted, epoch: this.epoch }, this.version);
          if (response.status !== 200) {
            throw new Error("Unable to upload a chunk");
          }

          ids.push(id);
        }
        body = JSON.stringify(ids);
      }
      header.chunks = true;
    }
    object.header = await this.cipher.pack(JSON.stringify(header), this.context(object, "header"));
    object.body = await this.cipher.pack(body, this.context(object, "body"));
    const state = { revision: object.revision, data, header, protocol: object.v };

    return { object, state, source: data };
  }


  async release_downloads(revision: string | null): Promise<void> {
    if (!revision) {
      return;
    }

    const object = await this.store.get<FileObject>("object-" + revision);
    if (object?.chunks?.length) {
      await this.store.remove(object.chunks.flatMap((id) => ["download-" + id, "download-age:" + id]));
    }
  }
}
