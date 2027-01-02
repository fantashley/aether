import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MatrixClient, MemoryStore } from "matrix-js-sdk";
import type { CryptoMode } from "./session";
import type { Session } from "./storage";

// A real client and the SDK's own sync, against a made-up homeserver.

const h = vi.hoisted(() => ({ store: null as unknown, closed: 0, saved: [] as string[] }));
vi.mock("./savedRooms", () => ({
  rebuildSavedRooms: () => {},
  savedRooms: () => h.store && { store: h.store, open: async () => {}, close: async () => void h.closed++ },
}));
const { EncryptionNotStarted, startClient, stopClient } = await import("./session");
const { cryptoDatabases, markStoreOpened, encryptionUnavailable } = await import("./crypto");
const { isFresh } = await import("./freshness");
const { syncsHeld, keysSaved } = await import("./syncHold");

const session: Session = { id: "s1", baseUrl: "https://hs.example", userId: "@me:hs.example", accessToken: "t", deviceId: "D" };
/** Where each sync asked to go on from. */
let asked: (string | null)[];
/** Why saving a sync's keys fails, if it does. */
let broken: Error | string | null;
/** Whether it throws at once, rather than returning a promise that fails. */
let atOnce: boolean;
let clients: MatrixClient[];
const again = vi.fn((_why: string) => true);

/** Saved rooms, as far as position "saved". */
function withSavedRooms() {
  const store = new MemoryStore();
  store.getSavedSyncToken = async () => "saved";
  store.getSavedSync = async () => ({ nextBatch: "saved", roomsData: { join: {}, invite: {}, leave: {}, knock: {} }, accountData: [] }) as never;
  h.store = store;
}
const start = async (mode: CryptoMode = "owned", signal?: AbortSignal) => {
  const c = await startClient(session, () => {}, mode, signal, again);
  clients.push(c);
  return c;
};

const real = MatrixClient.prototype.initRustCrypto;
const spy = () => vi.spyOn(MatrixClient.prototype, "initRustCrypto");
let init: ReturnType<typeof spy>;
beforeEach(() => {
  asked = [];
  broken = null;
  atOnce = false;
  clients = [];
  h.store = null;
  h.closed = 0;
  again.mockClear();
  keysSaved("s1");
  localStorage.clear();
  localStorage.setItem("aether.session", JSON.stringify(session));
  init = spy().mockImplementation(async function (this: MatrixClient) {
    await real.call(this, { useIndexedDB: false });
    const machine = (this.getCrypto() as unknown as { olmMachine: { receiveSyncChanges: (...a: unknown[]) => Promise<unknown> } }).olmMachine;
    const save = machine.receiveSyncChanges;
    machine.receiveSyncChanges = (...args) => {
      if (broken !== null && atOnce) throw broken;
      return broken !== null ? Promise.reject(broken) : save.apply(machine, args);
    };
  });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, opts?: RequestInit) => {
    const url = new URL(String(input));
    const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.pathname.endsWith("/versions")) return json({ versions: ["v1.11"] });
    if (url.pathname.endsWith("/filter")) return json({ filter_id: "f" });
    if (url.pathname.includes("/pushrules")) return json({ global: {} });
    if (url.pathname.endsWith("/keys/query")) return json({ device_keys: { [session.userId]: {} } });
    if (url.pathname.endsWith("/keys/upload")) return json({ one_time_key_counts: { signed_curve25519: 50 } });
    if (url.pathname.endsWith("/sync")) {
      asked.push(url.searchParams.get("since"));
      if (asked.length <= 3) return json({ next_batch: `n${asked.length}`, rooms: {}, to_device: { events: [] }, device_one_time_keys_count: { signed_curve25519: 50 } });
      return new Promise<Response>((_, no) => opts?.signal?.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError"))));
    }
    return json({ errcode: "M_NOT_FOUND" }, 404);
  });
});
afterEach(async () => {
  await Promise.all(clients.map(stopClient));
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const settle = () => new Promise((ok) => setTimeout(ok, 50));

it("goes on syncing while keys are saved", async () => {
  const c = await start();
  await vi.waitFor(() => expect(asked).toEqual([null, "n1", "n2", "n3"]));
  expect(syncsHeld(c)).toBeNull();
  expect(isFresh(c)).toBe(true);
});

it("asks for no more, and saves no position, once a sync's keys couldn't be saved", async () => {
  withSavedRooms();
  broken = new Error("the disk is full");
  const c = await start();
  await vi.waitFor(() => expect(syncsHeld(c)).toContain("the disk is full"));
  await settle();
  expect(asked).toEqual(["saved"]); // The server still has what came after "saved".
  expect(h.closed).toBe(1);
  expect(isFresh(c)).toBe(false);
});

it("starts again by itself, waiting longer each time until keys are saved", async () => {
  withSavedRooms();
  broken = new Error("no");
  const delays: number[] = [];
  const timer = vi.spyOn(globalThis, "setTimeout");
  const retries = () => timer.mock.calls.filter(([fn]) => String(fn).includes("unsaved"));
  for (let i = 0; i < 8; i++) {
    timer.mockClear();
    asked = [];
    const c = await start();
    await vi.waitFor(() => expect(syncsHeld(c)).not.toBeNull());
    const [[run, ms]] = retries();
    delays.push(ms!);
    (run as () => void)();
  }
  expect(delays).toEqual([5, 10, 20, 40, 80, 160, 300, 300].map((s) => s * 1000));
  expect(again.mock.calls).toEqual(Array(8).fill(["unsaved"]));
  broken = null;
  asked = [];
  await start();
  await vi.waitFor(() => expect(asked.length).toBe(4));
  broken = new Error("no");
  asked = [];
  timer.mockClear();
  const c = await start();
  await vi.waitFor(() => expect(syncsHeld(c)).not.toBeNull());
  expect(retries()[0][1]).toBe(5_000);
  timer.mockRestore();
});

it("doesn't start again once stopped", async () => {
  withSavedRooms();
  broken = new Error("no");
  const clear = vi.spyOn(globalThis, "clearTimeout");
  const timer = vi.spyOn(globalThis, "setTimeout");
  const c = await start();
  await vi.waitFor(() => expect(syncsHeld(c)).not.toBeNull());
  const i = timer.mock.calls.findIndex(([fn]) => String(fn).includes("unsaved"));
  await stopClient(c);
  expect(clear).toHaveBeenCalledWith(timer.mock.results[i].value);
  clear.mockRestore();
  timer.mockRestore();
});

it("shows saved rooms but doesn't sync if encryption can't start where it has before", async () => {
  await markStoreOpened("s1");
  withSavedRooms();
  init.mockRejectedValue(new Error("couldn't open the database"));
  const c = await start();
  expect(syncsHeld(c)).toContain("couldn't open the database");
  expect(encryptionUnavailable(c)).toContain("couldn't open the database");
  await settle();
  expect(asked).toEqual([]);
  expect(h.closed).toBe(0); // They're still being shown.
});

it("fails to start then if there are no saved rooms to show", async () => {
  await markStoreOpened("s1");
  init.mockRejectedValue(new Error("couldn't open the database"));
  await expect(start()).rejects.toBeInstanceOf(EncryptionNotStarted);
  await settle();
  expect(asked).toEqual([]);
});

it("syncs without encryption on a device where it has never run: nobody has keys to send it", async () => {
  init.mockRejectedValue(new Error("no databases here"));
  const c = await start();
  await vi.waitFor(() => expect(asked.length).toBe(4));
  expect(syncsHeld(c)).toBeNull();
  expect(encryptionUnavailable(c)).toContain("no databases here");
});

it("holds them however the failure comes: thrown at once, or not even an error", async () => {
  for (const [what, now] of [[new Error("no"), true], ["", true], ["", false]] as const) {
    withSavedRooms();
    asked = [];
    [broken, atOnce] = [what, now];
    const c = await start();
    await vi.waitFor(() => expect(syncsHeld(c)).not.toBeNull());
    await settle();
    expect(asked).toEqual(["saved"]);
  }
});

it("holds them while the client is being stopped too, without starting again", async () => {
  withSavedRooms();
  broken = new Error("no");
  const stopping = new AbortController();
  const timer = vi.spyOn(globalThis, "setTimeout");
  init.mockImplementationOnce(async function (this: MatrixClient) {
    await real.call(this, { useIndexedDB: false });
    const machine = (this.getCrypto() as unknown as { olmMachine: { receiveSyncChanges: () => Promise<unknown> } }).olmMachine;
    machine.receiveSyncChanges = async () => {
      stopping.abort(); // As App does first, before it leaves calls and stops the client.
      throw broken;
    };
  });
  const c = await start("owned", stopping.signal);
  await vi.waitFor(() => expect(syncsHeld(c)).not.toBeNull());
  await settle();
  expect(asked).toEqual(["saved"]);
  expect(timer.mock.calls.filter(([fn]) => String(fn).includes("unsaved"))).toEqual([]);
  timer.mockRestore();
});

it("doesn't sync where encryption has run but this browser no longer lets it", async () => {
  await markStoreOpened("s1");
  await expect(start({ without: "No Web Locks." })).rejects.toBeInstanceOf(EncryptionNotStarted);
  await settle();
  expect(asked).toEqual([]);
});

it("publishes no keys if it can't be noted that encryption has run", async () => {
  localStorage.setItem("aether.session", JSON.stringify({ ...session, cryptoKey: btoa("k".repeat(32)) }));
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  // Nothing can be written: it doesn't run at all.
  const c = await start();
  expect(c.getCrypto()).toBeUndefined();
  expect(init).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(asked.length).toBe(4)); // As on any device where it hasn't run.
  // Nor only the mark itself: it has run, so it mustn't sync.
  await stopClient(c);
  asked = [];
  set.mockImplementation((_key, value) => {
    if (value === "1") throw new DOMException("full", "QuotaExceededError");
  });
  await expect(start()).rejects.toBeInstanceOf(EncryptionNotStarted);
  await settle();
  expect(asked).toEqual([]);
  set.mockRestore();
});

it("tells by the databases that encryption has run, if that couldn't be noted before", async () => {
  localStorage.setItem("aether.session", JSON.stringify({ ...session, cryptoKey: btoa("k".repeat(32)) }));
  vi.stubGlobal("indexedDB", { databases: async () => cryptoDatabases("s1").map((name) => ({ name })) });
  init.mockRejectedValueOnce(new Error("busy"));
  await expect(start()).rejects.toBeInstanceOf(EncryptionNotStarted);
  await settle();
  expect(asked).toEqual([]);
  // Storage still being full doesn't keep it from running.
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  const c = await start();
  expect(c.getCrypto()).toBeTruthy();
  await vi.waitFor(() => expect(asked.length).toBe(4));
  set.mockRestore();
});

it("runs on a device already marked when nothing more can be written", async () => {
  localStorage.setItem("aether.session", JSON.stringify({ ...session, cryptoKey: btoa("k".repeat(32)) }));
  await markStoreOpened("s1");
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  expect((await start()).getCrypto()).toBeTruthy();
  await vi.waitFor(() => expect(asked.length).toBe(4));
  set.mockRestore();
});

it("doesn't take a first start that failed halfway for encryption having run", async () => {
  vi.stubGlobal("indexedDB", { databases: async () => cryptoDatabases("s1").map((name) => ({ name })) });
  localStorage.setItem("aether.crypto.store.s1", "0");
  init.mockRejectedValueOnce(new Error("busy"));
  const c = await start();
  await vi.waitFor(() => expect(asked.length).toBe(4));
  expect(syncsHeld(c)).toBeNull();
});
