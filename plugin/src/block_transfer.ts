// ./plugin/src/block_transfer.ts

import { Connection } from "./connection";
import { from_base64, hash_bytes, to_base64, VaultCrypto } from "./crypto";
import { LocalStore } from "./local_store";
import { BlockInfo, MAX_FILE_SIZE } from "./sync_types";
import { as_record, is_list } from "./validation";

const MIN_BLOCK = 256 * 1024;
const MAX_BLOCK = 2 * 1024 * 1024;
const BLOCK_MASK = (1 << 20) - 1;
const GEAR = new Uint32Array(256);
let seed = 0x9e3779b9;
for (let index = 0; index < GEAR.length; index++) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  GEAR[index] = seed >>> 0;
}



export async function* block_ranges(bytes: Uint8Array): AsyncGenerator<{ start: number; end: number }> {
  let start = 0;
  let hash = 0;
  for (let index = 0; index < bytes.length; index++) {
    hash = ((hash << 1) + GEAR[bytes[index]]) >>> 0;
    const size = index + 1 - start;
    if (size >= MAX_BLOCK || size >= MIN_BLOCK && (hash & BLOCK_MASK) === 0) {
      yield { start, end: index + 1 };
      start = index + 1;
      hash = 0;
    }
    if (index && index % MIN_BLOCK === 0) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
  }
  if (start < bytes.length) {
    yield { start, end: bytes.length };
  }
}


export class BlockTransfer {
  private connection: Connection;
  private store: LocalStore;
  private cipher: VaultCrypto;
  private epoch: number;
  private version: number;
  private secret: string;
  on_progress: (() => Promise<void>) | null = null;


  constructor(connection: Connection, store: LocalStore, cipher: VaultCrypto, epoch: number) {
    this.connection = connection;
    this.store = store;
    this.cipher = cipher;
    this.epoch = epoch;
    this.version = connection.get_version();
    this.secret = connection.get_data_context();
  }


  private context(key: string): string {
    return JSON.stringify([this.secret, "sync-block-v1", this.epoch, key]);
  }


  private async yield_control(): Promise<void> {
    await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    await this.on_progress?.();
  }


  async upload(bytes: Uint8Array<ArrayBuffer>): Promise<BlockInfo[]> {
    const ranges = block_ranges(bytes);
    const prepared: { start: number; end: number; hash: string; block?: BlockInfo }[] = [];
    for await (const range of ranges) {
      const hash = await hash_bytes(bytes.subarray(range.start, range.end));
      let block = await this.store.get<BlockInfo>("block-" + this.epoch + "-" + hash);
      if (block && (block.hash !== hash || block.size !== range.end - range.start || !/^[a-f0-9]{64}$/.test(block.id) || !/^[a-f0-9-]{36}$/.test(block.key))) {
        block = undefined;
      }
      prepared.push({ ...range, hash, block });
      await this.yield_control();
    }
    const present = new Set<string>();
    const ids = prepared.flatMap((item) => item.block ? [item.block.id] : []);
    for (let offset = 0; offset < ids.length; offset += 512) {
      const response = await this.connection.request("POST", "/chunks/check", { ids: ids.slice(offset, offset + 512), epoch: this.epoch }, this.version);
      const found = response.status === 200 ? as_record(response.json)?.ids : undefined;
      if (!is_list(found)) {
        throw new Error("Unable to check uploaded blocks");
      }
      for (const id of found) {
        if (typeof id !== "string") {
          throw new Error("Invalid uploaded block ID");
        }
        present.add(id);
      }
    }
    const result: BlockInfo[] = [];
    for (const item of prepared) {
      let block = item.block ?? await this.store.get<BlockInfo>("block-" + this.epoch + "-" + item.hash);
      if (!block || !present.has(block.id)) {
        const key = crypto.randomUUID();
        const data = await this.cipher.pack(to_base64(bytes.subarray(item.start, item.end)), this.context(key));
        const id = await hash_bytes(new TextEncoder().encode(data));
        const response = await this.connection.request("PUT", "/chunks/" + id, { data, epoch: this.epoch }, this.version);
        if (response.status !== 200) {
          throw new Error("Unable to upload a block");
        }

        block = { id, key, hash: item.hash, size: item.end - item.start };
        await this.store.set("block-" + this.epoch + "-" + item.hash, block);
        present.add(id);
      }
      result.push(block);
      await this.yield_control();
    }

    return result;
  }


  async download(blocks: BlockInfo[], size: number): Promise<Uint8Array<ArrayBuffer>> {
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_SIZE || !Array.isArray(blocks) || blocks.length > 8192) {
      throw new Error("Invalid block list");
    }
    let total = 0;
    for (const block of blocks) {
      if (!block || !/^[a-f0-9]{64}$/.test(block.id) || !/^[a-f0-9]{64}$/.test(block.hash) || !/^[a-f0-9-]{36}$/.test(block.key) || !Number.isInteger(block.size) || block.size <= 0 || block.size > MAX_BLOCK) {
        throw new Error("Invalid block list");
      }
      total += block.size;
    }
    if (total !== size) {
      throw new Error("Block size check failed");
    }

    const result = new Uint8Array(size);
    let offset = 0;
    for (const block of blocks) {
      const cached = await this.store.get<{ data: string; created: number }>("download-" + block.id);
      let encrypted = cached?.data;
      if (!encrypted) {
        const response = await this.connection.request("GET", "/chunks/" + block.id, undefined, this.version);
        if (response.status !== 200) {
          throw new Error("Unable to download a block");
        }

        const data = as_record(response.json)?.data;
        encrypted = typeof data === "string" ? data : undefined;
      }
      if (typeof encrypted !== "string" || await hash_bytes(new TextEncoder().encode(encrypted)) !== block.id) {
        await this.store.remove(["download-" + block.id]);
        throw new Error("Block check failed");
      }
      await this.store.set_many({ ["download-" + block.id]: { data: encrypted }, ["download-age:" + block.id]: Date.now() });
      const plain = from_base64(await this.cipher.unpack(encrypted, this.context(block.key)));
      if (plain.length !== block.size || await hash_bytes(plain) !== block.hash) {
        throw new Error("Block check failed");
      }
      result.set(plain, offset);
      offset += plain.length;
      await this.store.set("block-" + this.epoch + "-" + block.hash, block);
      await this.yield_control();
    }

    return result;
  }
}
