// ./plugin/src/local_store.ts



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


  close(): void {
    this.db?.close();
    this.db = null;
  }
}
