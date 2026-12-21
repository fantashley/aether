import { vi } from "vitest";

/**
 * Web Locks (missing from jsdom), serialising like the real thing, and like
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
