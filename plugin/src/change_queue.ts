// ./plugin/src/change_queue.ts

import { LocalStore } from "./local_store";



export class ChangeQueue {
  private store: LocalStore;
  private entries: Record<string, number> = Object.create(null);
  private times: Record<string, number> = Object.create(null);
  private ready = false;
  private writes = Promise.resolve();
  private failure: unknown = null;
  private clock = 0;
  private scheduled = false;


  constructor(store: LocalStore) {
    this.store = store;
  }


  async load(): Promise<void> {
    const saved = await this.store.get<Record<string, number>>("change-queue") ?? {};
    const times = await this.store.get<Record<string, number>>("change-times") ?? {};
    this.entries = Object.assign(Object.create(null), saved, this.entries);
    this.times = Object.assign(Object.create(null), times, this.times);
    this.clock = 0;
    for (const version of Object.values(this.entries)) {
      this.clock = Math.max(this.clock, version);
    }
    this.ready = true;
    this.persist();
    await this.flush();
  }


  snapshot(): Record<string, number> {
    return { ...this.entries };
  }


  add(paths: Iterable<string>): void {
    for (const path of paths) {
      this.clock++;
      this.entries[path] = this.clock;
      this.times[path] = Date.now();
    }
    this.persist();
  }


  acknowledge(path: string, version: number): void {
    if (typeof version === "number" && this.entries[path] === version) {
      delete this.entries[path];
      delete this.times[path];
      this.persist();
    }
  }


  private persist(): void {
    if (!this.ready || this.scheduled) {
      return;
    }

    this.scheduled = true;
    this.writes = this.writes.then(async () => {
      const entries = this.snapshot();
      const times = { ...this.times };
      this.scheduled = false;
      try {
        await this.store.set_many({ "change-queue": entries, "change-times": times });
        this.failure = null;
      } catch (error) {
        this.failure = error;
      }
    });
  }


  async flush(): Promise<void> {
    let pending;
    do {
      pending = this.writes;
      await pending;
    } while (pending !== this.writes);
    if (this.failure) {
      this.persist();
      await this.writes;
    }
    if (this.failure) {
      throw this.failure;
    }
  }


  async reset(): Promise<void> {
    await this.flush();
    this.ready = false;
    this.entries = Object.create(null);
    this.times = Object.create(null);
  }


  time(path: string): number {
    return this.times[path] ?? Date.now();
  }
}
