// ./plugin/src/local_store.ts



function prefix_range(prefix: string): IDBKeyRange | undefined {
  if (typeof IDBKeyRange === "undefined") {
    return undefined;
  }

  const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);

  return IDBKeyRange.bound(prefix, end, false, true);
}


export class LocalStore {
  private db: IDBDatabase | null = null;


  async open(name: string): Promise<void> {
    this.db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("syncio-" + name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("state");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }


  async get<T>(key: string): Promise<T | undefined> {
    if (!this.db) {
      throw new Error("Local store is closed");
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction("state", "readonly");
      const request = transaction.objectStore("state").get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }


  async entries<T>(prefix: string): Promise<Record<string, T>> {
    if (!this.db) {
      throw new Error("Local store is closed");
    }

    return new Promise((resolve, reject) => {
      const result: Record<string, T> = Object.create(null);
      const transaction = this.db!.transaction("state", "readonly");
      const request = transaction.objectStore("state").openCursor(prefix_range(prefix));
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          const key = String(cursor.key);
          if (key.startsWith(prefix) && cursor.value) {
            result[key.slice(prefix.length)] = cursor.value;
          }
          cursor.continue();
        }
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  }


  async set(key: string, value: unknown): Promise<void> {
    await this.set_many({ [key]: value });
  }


  async set_many(values: Record<string, unknown>): Promise<void> {
    if (!this.db) {
      throw new Error("Local store is closed");
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db!.transaction("state", "readwrite");
      const state = transaction.objectStore("state");
      for (const [key, value] of Object.entries(values)) {
        state.put(value, key);
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }


  async remove(keys: string[]): Promise<void> {
    if (!this.db || !keys.length) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const transaction = this.db!.transaction("state", "readwrite");
      for (const key of keys) {
        transaction.objectStore("state").delete(key);
      }
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  }


  async clean_cache(keep_objects: Set<string>, keep_blocks: Set<string>): Promise<void> {
    if (!this.db) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const transaction = this.db!.transaction("state", "readwrite");
      const store = transaction.objectStore("state");
      const objects = store.openKeyCursor(prefix_range("object-"));
      objects.onsuccess = () => {
        const cursor = objects.result;
        if (cursor) {
          const key = String(cursor.key);
          if (key.startsWith("object-") && !keep_objects.has(key.slice(7))) {
            store.delete(cursor.primaryKey);
          }
          cursor.continue();
        }
      };
      const ages = store.openCursor(prefix_range("download-age:"));
      ages.onsuccess = () => {
        const cursor = ages.result;
        if (cursor) {
          const key = String(cursor.key);
          const id = key.slice(13);
          if (key.startsWith("download-age:") && !keep_blocks.has(id) && cursor.value < Date.now() - 86400000) {
            store.delete("download-" + id);
            cursor.delete();
          }
          cursor.continue();
        }
      };
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.onerror = () => reject(transaction.error);
    });
  }


  close(): void {
    this.db?.close();
    this.db = null;
  }
}
