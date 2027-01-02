import { IndexedDBStore, MemoryStore } from "matrix-js-sdk";
import { timed } from "../trialTimes";
import { REBUILD_MARK, syncDatabase, syncStoreName } from "./crypto";

// A session's saved copy of its rooms, so the app opens on them at once and
// then catches up (#223). Only for the tab that owns the device: two would
// overwrite each other's.

/** How long to wait for the saved rooms to open. They're only a copy: past this, the rooms come from the server. */
export const OPEN_SAVED_MS = 3_000;
/** How long closing waits for writes under way. */
const CLOSE_MS = 5_000;

const NO_FALLBACK = new Set<string | symbol>([
  "saveToDeviceBatches",
  "getOldestToDeviceBatch",
  "removeToDeviceBatch",
  "getUserProfile",
  "storeUserProfiles",
  "removeUserProfiles",
]);

export interface SavedRooms {
  store: IndexedDBStore;
  /** Open them, once the store has its client. If that fails or takes too long, the store carries on in memory alone. */
  open(): Promise<void>;
  /** Nothing is written once this is called; resolves when what was being written is done, and the database closed. */
  close(): Promise<void>;
}

/** Null where there's no IndexedDB. */
export function savedRooms(sessionId: string): SavedRooms | null {
  if (typeof indexedDB === "undefined") return null;
  let closed = false;
  const connections = new Set<IDBDatabase>();
  // The SDK's database code also deletes and reopens by itself when loading
  // fails, however late: that must stop at closing too.
  const factory = {
    open(name: string, version?: number) {
      if (closed) throw new Error("The saved rooms are closed.");
      const req = indexedDB.open(name, version);
      req.addEventListener?.("success", () => {
        if (closed) req.result.close();
        else connections.add(req.result);
      });
      return req;
    },
    deleteDatabase(name: string) {
      if (closed) throw new Error("The saved rooms are closed.");
      return indexedDB.deleteDatabase(name);
    },
  } as IDBFactory;
  const store = new IndexedDBStore({ indexedDB: factory, dbName: syncStoreName(sessionId) });
  const real = store.backend;
  // For what the SDK asks of the database without a fallback of its own.
  const memory = new MemoryStore();
  const pending = new Set<Promise<unknown>>();
  // The SDK goes on using its store for a moment after it's stopped (it
  // finishes the sync it was on), when another tab may already have the
  // database. So everything passes here, and once closed nothing does: the
  // SDK takes the refusal as a failed database and turns to memory. (It
  // then tries to delete the database, which mustn't happen either.)
  store._backend = new Proxy(real, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        if (closed) {
          if (key === "clearDatabase" || key === "destroy") return;
          if (NO_FALLBACK.has(key)) return Reflect.apply(Reflect.get(memory, key) as (...a: unknown[]) => unknown, memory, args);
          throw new Error("The saved rooms are closed.");
        }
        const job = async () => (value as (...a: unknown[]) => unknown).apply(target, args);
        // Test build: only timed, when it's saved anyway.
        const run = key === "syncToDatabase" ? timed(sessionId.startsWith("trial-") ? "saving the test account's rooms" : "saving your own rooms", job) : job();
        pending.add(run);
        try {
          return await run;
        } finally {
          pending.delete(run);
        }
      };
    },
  });

  const close = async () => {
    closed = true;
    await within(Promise.allSettled([...pending]), CLOSE_MS);
    // A write still under way finishes first, or not at all.
    for (const db of connections) db.close();
    connections.clear();
  };
  return {
    store,
    async open() {
      // The last run found the copy unusable, or missing something: start it afresh.
      const mark = REBUILD_MARK + sessionId;
      if (localStorage.getItem(mark) !== null) {
        const gone = await within(remove(syncDatabase(sessionId)), OPEN_SAVED_MS);
        if (!gone) return void close();
        localStorage.removeItem(mark);
      }
      const opened = store.startup().then(
        () => true,
        () => false,
      );
      if (!(await within(opened, OPEN_SAVED_MS))) void close();
    },
    close,
  };
}

/** Have the saved rooms fetched afresh at the next start. */
export function rebuildSavedRooms(sessionId: string) {
  localStorage.setItem(REBUILD_MARK + sessionId, "1");
}

function remove(name: string): Promise<boolean> {
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve(true);
    req.onerror = () => resolve(false);
  });
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([promise, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]);
  clearTimeout(timer);
  return result;
}
