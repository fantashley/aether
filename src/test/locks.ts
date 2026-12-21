import { vi } from "vitest";

/**
 * Web Locks (missing from jsdom), serializing like the real thing, and like
 * it granting the lock in a later task, not within the caller's microtasks.
 */
export function installLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  const request = vi.fn((_name: string, _opts: unknown, fn: () => Promise<unknown>) => {
    const granted = () => new Promise<void>((r) => setTimeout(r, 0));
    const run = tail.then(granted, granted).then(fn);
    tail = run.catch(() => {});
    return run;
  });
  Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
  return request;
}

// Web Locks with names, `ifAvailable` and `signal`, granted in a later task like the real thing.
export function installNamedLocks() {
  const held = new Set<string>();
  const queues = new Map<string, Array<() => void>>();
  const grantNext = (name: string) => {
    const next = queues.get(name)?.shift();
    if (next) next();
    else held.delete(name);
  };
  const request = (
    name: string,
    opts: { ifAvailable?: boolean; signal?: AbortSignal },
    fn: (lock: { name: string } | null) => Promise<unknown>,
  ) =>
    new Promise<unknown>((resolve, reject) => {
      if (opts.ifAvailable && held.has(name)) {
        setTimeout(() => fn(null).then(resolve, reject), 0);
        return;
      }
      const run = () => {
        setTimeout(() => {
          fn({ name })
            .then(resolve, reject)
            .finally(() => grantNext(name));
        }, 0);
      };
      if (!held.has(name)) {
        held.add(name);
        run();
        return;
      }
      const q = queues.get(name) ?? [];
      queues.set(name, q);
      q.push(run);
      opts.signal?.addEventListener("abort", () => {
        const i = q.indexOf(run);
        if (i >= 0) q.splice(i, 1);
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
  return held;
}

