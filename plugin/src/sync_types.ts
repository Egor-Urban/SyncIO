// ./plugin/src/sync_types.ts

export interface SyncPolicy {
  plugins: string[];
  themes: string[];
  configs: boolean;
  plugins_enabled: boolean;
  themes_enabled: boolean;
}


export interface SlotInfo {
  initialized: boolean;
  vault_name: string | null;
  encryption: boolean;
  crypto: { salt: string; check: string } | null;
}


export interface FileHeader {
  path: string;
  mtime: number;
  hash: string;
  binary: boolean;
  depth: number;
  chunks?: boolean;
}


export interface FileObject {
  v: 1;
  path: string;
  revision: string;
  base: string | null;
  mode: "snapshot" | "patch" | "delete";
  header: string;
  body: string;
}


export interface FileState {
  revision: string | null;
  data: string | null;
  header: FileHeader;
}
