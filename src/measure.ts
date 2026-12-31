// For a test build only, never merged: https://github.com/fantashley/aether/issues/322
// How long a call from the page to a key file in the app takes, against the web view's own storage.
import { invoke } from "@tauri-apps/api/core";

const call = (...bytes: number[]) => invoke<ArrayBuffer>("plugin:aether|measure_call", new Uint8Array(bytes));
const filled = (kind: number, size: number) => {
  const bytes = new Uint8Array(size).fill(7);
  bytes[0] = kind;
  return bytes;
};
const send = (bytes: Uint8Array) => invoke<ArrayBuffer>("plugin:aether|measure_call", bytes);

/** Web views round their clock, to 1 ms or so, so what counts is the average. */
async function time(name: string, n: number, one: (i: number) => Promise<unknown>): Promise<string> {
  await one(0); // The first may set things up.
  let slowest = 0;
  const start = performance.now();
  for (let i = 0; i < n; i++) {
    const t = performance.now();
    await one(i);
    slowest = Math.max(slowest, performance.now() - t);
  }
  return `${name}: ${((performance.now() - start) / n).toFixed(2)} ms each, slowest ${slowest.toFixed(0)} ms`;
}

const done = <T>(r: IDBRequest<T>) => new Promise<T>((ok, fail) => ((r.onsuccess = () => ok(r.result)), (r.onerror = () => fail(r.error))));
const DB = "aether-measure";

/** Time every kind of call. Each kind is made 300 times, one after another, as the encryption does. */
export async function timeCalls(): Promise<string> {
  await invoke("plugin:aether|measure_open");
  const lines: string[] = [];
  try {
    const back = new Uint8Array(await call(0, 1, 2, 3));
    if (back.join() !== "1,2,3") throw new Error("A call came back wrong");
    lines.push(await time("There and back, 100 bytes", 300, () => send(filled(0, 100))));
    lines.push(await time("There and back, 10 KB", 300, () => send(filled(0, 10_000))));
    lines.push(await time("Read a key", 300, (i) => call(1, i % 32)));
    lines.push(
      await time("Save a key", 300, (i) => {
        const bytes = filled(2, 1500);
        bytes[1] = i % 32;
        return send(bytes);
      }),
    );
    const start = performance.now();
    await Promise.all(Array.from({ length: 300 }, (_, i) => call(1, i % 32)));
    lines.push(`300 reads at once: ${(performance.now() - start).toFixed(0)} ms in all`);
  } finally {
    await invoke("plugin:aether|measure_close");
  }

  // Bare bytes in IndexedDB, where the keys are today. Aether's are encrypted first, and so are the ones above.
  const open = indexedDB.open(DB);
  open.onupgradeneeded = () => open.result.createObjectStore("keys");
  const db = await done(open);
  try {
    const store = (mode: IDBTransactionMode) => db.transaction("keys", mode).objectStore("keys");
    lines.push(await time("IndexedDB, save (not encrypted)", 300, (i) => new Promise<void>((ok, fail) => {
      const s = store("readwrite");
      s.put(filled(0, 1500), i % 32);
      s.transaction.oncomplete = () => ok();
      s.transaction.onabort = () => fail(s.transaction.error);
    })));
    lines.push(await time("IndexedDB, read (not encrypted)", 300, (i) => done(store("readonly").get(i % 32))));
  } finally {
    db.close();
    indexedDB.deleteDatabase(DB);
  }
  return lines.join("\n");
}

export const setUp = (server: string) => invoke<number>("plugin:aether|measure_set_up", { keys: 5000, server });
export async function forget() {
  indexedDB.deleteDatabase(DB);
  await invoke("plugin:aether|measure_forget");
}

/** What the extension wrote down. A start with no end is one that iOS cut off, or that's still going. */
export async function extensionLog(): Promise<string> {
  const log = await invoke<string>("plugin:aether|measure_log");
  const started = new Set<string>();
  const ended = new Set<string>();
  for (const line of log.split("\n").filter(Boolean)) {
    try {
      const { id, at } = JSON.parse(line) as { id: string; at: string };
      if (at === "start") started.add(id);
      if (at === "end") ended.add(id);
    } catch {
      // Cut short. The log below still shows it.
    }
  }
  return `Notifications: ${ended.size} finished, ${[...started].filter((id) => !ended.has(id)).length} cut off\n${log}`;
}
