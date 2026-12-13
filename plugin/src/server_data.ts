// ./plugin/src/server_data.ts

import { SlotInfo } from "./sync_types";
import { as_record, is_list, is_natural } from "./validation";


export function read_slot(value: unknown): SlotInfo {
  const slot = as_record(value);
  if (!slot || typeof slot.initialized !== "boolean" || typeof slot.encryption !== "boolean" ||
    (slot.initialized ? typeof slot.vault_name !== "string" || !slot.vault_name : slot.vault_name != null && typeof slot.vault_name !== "string") ||
    (slot.epoch != null && !is_natural(slot.epoch)) ||
    (slot.protocol != null && (!is_natural(slot.protocol) || slot.protocol === 0)) ||
    (slot.data_context != null && (typeof slot.data_context !== "string" || !slot.data_context || slot.data_context.length > 512))) {
    throw new Error("Invalid server vault settings");
  }
  let crypto: SlotInfo["crypto"] = null;
  if (slot.crypto != null) {
    const key = as_record(slot.crypto);
    if (typeof key?.salt !== "string" || typeof key.check !== "string") {
      throw new Error("Invalid server encryption settings");
    }
    crypto = { salt: key.salt, check: key.check };
  }

  return {
    protocol: slot.protocol ?? undefined,
    epoch: slot.epoch ?? undefined,
    initialized: slot.initialized,
    vault_name: typeof slot.vault_name === "string" ? slot.vault_name : null,
    encryption: slot.encryption,
    crypto,
    data_context: slot.data_context,
  };
}


export function read_settings(value: unknown): { revision: number; policy?: string } {
  const settings = as_record(value);
  if (!is_natural(settings?.revision)) {
    throw new Error("Invalid settings revision");
  }
  if (settings.data == null) {
    return { revision: settings.revision };
  }
  const data = as_record(settings.data);
  if (typeof data?.policy !== "string") {
    throw new Error("Invalid sync settings");
  }

  return { revision: settings.revision, policy: data.policy };
}


export function read_snapshot(value: unknown) {
  const snapshot = as_record(value);
  if (!is_natural(snapshot?.cursor) || !is_list(snapshot.entries) ||
    (snapshot.next != null && typeof snapshot.next !== "string")) {
    throw new Error("Invalid server snapshot");
  }
  const entries = snapshot.entries.map((value) => {
    const entry = as_record(value);
    if (typeof entry?.path !== "string" || typeof entry.revision !== "string") {
      throw new Error("Invalid server snapshot");
    }

    return { path: entry.path, revision: entry.revision };
  });

  return { entries, cursor: snapshot.cursor, next: snapshot.next };
}


export function read_changes(values: unknown[], cursor: number) {
  return values.map((value) => {
    const change = as_record(value);
    if (!is_natural(change?.cursor) || change.cursor <= cursor ||
      typeof change.path !== "string" || typeof change.revision !== "string") {
      throw new Error("Invalid change log");
    }
    cursor = change.cursor;

    return { cursor, path: change.path, revision: change.revision };
  });
}
