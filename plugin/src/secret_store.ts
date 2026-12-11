// ./plugin/src/secret_store.ts

import { App } from "obsidian";



export function is_secret_id(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9-]{1,64}$/.test(value);
}


export function load_secret_ref(app: App, value: unknown, kind: "secret" | "password"): { id: string; value: string } {
  if (is_secret_id(value)) {
    return { id: value, value: app.secretStorage.getSecret(value) ?? "" };
  }

  const id = `syncio-${crypto.randomUUID()}-${kind}`;
  let secret = "";
  if (typeof value === "string" && app.secretStorage.listSecrets().includes(value)) {
    secret = app.secretStorage.getSecret(value) ?? "";
    app.secretStorage.setSecret(id, secret);
  }

  return { id, value: secret };
}


export function encryption_key_id(namespace: string): string {
  if (!/^[a-f0-9]{64}$/.test(namespace)) {
    throw new Error("Invalid vault ID");
  }

  return "syncio-" + BigInt("0x" + namespace).toString(36) + "-key";
}


export function read_encryption_key(app: App, namespace: string): string {
  const id = encryption_key_id(namespace);
  const key = app.secretStorage.getSecret(id);
  if (key !== null) {
    return key;
  }

  const old_id = "syncio-" + namespace + "-key";
  if (!app.secretStorage.listSecrets().includes(old_id)) {
    return "";
  }

  const old_key = app.secretStorage.getSecret(old_id) ?? "";
  app.secretStorage.setSecret(id, old_key);

  return old_key;
}
