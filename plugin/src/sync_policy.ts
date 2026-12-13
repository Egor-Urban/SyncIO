// ./plugin/src/sync_policy.ts

import { SyncPolicy } from "./sync_types";



export function is_syncio_plugin(id: string): boolean {
  return id.toLowerCase() === "syncio";
}


export function read_policy(value: unknown): SyncPolicy {
  const policy = value as Partial<SyncPolicy> | null;
  if (!policy || !Array.isArray(policy.plugins) || !Array.isArray(policy.themes) || !policy.plugins.every((id) => typeof id === "string") || !policy.themes.every((id) => typeof id === "string") || typeof policy.configs !== "boolean") {
    throw new Error("Invalid sync settings");
  }
  if (policy.plugins_enabled !== undefined && typeof policy.plugins_enabled !== "boolean" || policy.themes_enabled !== undefined && typeof policy.themes_enabled !== "boolean") {
    throw new Error("Invalid sync settings");
  }

  const plugins = policy.plugins.filter((id) => !is_syncio_plugin(id));
  return {
    plugins,
    themes: [...policy.themes],
    configs: policy.configs,
    plugins_enabled: policy.plugins_enabled ?? plugins.length > 0,
    themes_enabled: policy.themes_enabled ?? policy.themes.length > 0,
  };
}
