// ./plugin/src/sync_types.ts

export const FOLDER_DATA = "syncio:folder";



export interface SyncPolicy {
  plugins: string[];
  themes: string[];
  configs: boolean;
  plugins_enabled: boolean;
  themes_enabled: boolean;
}


export interface SlotInfo {
  epoch?: number;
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
  folder?: boolean;
}


export interface FileObject {
  epoch?: number;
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
