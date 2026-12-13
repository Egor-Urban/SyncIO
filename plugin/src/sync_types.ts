// ./plugin/src/sync_types.ts

export const FOLDER_DATA = "syncio:folder";
export const BINARY_DATA = "syncio:binary:";
export const MAX_FILE_SIZE = 256 * 1024 * 1024;



export interface SyncPolicy {
  plugins: string[];
  themes: string[];
  configs: boolean;
  plugins_enabled: boolean;
  themes_enabled: boolean;
}


export interface SlotInfo {
  data_context?: string | null;
  protocol?: number;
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
  block_format?: number;
  size?: number;
}


export interface FileObject {
  epoch?: number;
  v: 1 | 2;
  path: string;
  revision: string;
  base: string | null;
  mode: "snapshot" | "patch" | "delete";
  header: string;
  body: string;
  chunks?: string[];
}


export interface FileState {
  protocol?: number;
  revision: string | null;
  data: string | null;
  header: FileHeader;
}


export interface BlockInfo {
  id: string;
  key: string;
  hash: string;
  size: number;
}
