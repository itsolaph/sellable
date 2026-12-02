type Entry<T> = { value: T; expires: number };

export class TtlCache {
  private store = new Map<string, Entry<unknown>>();
  private inflight = new Map<string, Promise<unknown>>();

  get<T>(key: string): T | undefined {
    const hit = this.store.get(key) as Entry<T> | undefined;
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set<T>(key: string, value: T, ttlMs: number): T {
    this.store.set(key, { value, expires: Date.now() + ttlMs });
    if (this.store.size > 800) {
      const now = Date.now();
      for (const [k, v] of this.store) if (v.expires <= now) this.store.delete(k);
    }
    return value;
  }

  /** Deduplicates concurrent misses so a burst of rows shares one upstream call. */
  async wrap<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const hit = this.get<T>(key);
    if (hit !== undefined) return hit;
    const running = this.inflight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const p = fn()
      .then((value) => {
        this.set(key, value, ttlMs);
        return value;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** A serial queue with a minimum gap, for APIs that allow roughly one call per second. */
export class Queue {
  private tail: Promise<void> = Promise.resolve();
  private last = 0;

  constructor(private readonly gapMs: number) {}

  run<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.tail.then(async () => {
      const wait = this.last + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.last = Date.now();
      return fn();
    });
    this.tail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }
}
