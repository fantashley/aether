import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MatrixClient, MemoryStore } from "matrix-js-sdk";
import { StoreHandle } from "@matrix-org/matrix-sdk-crypto-wasm";
import type { Session } from "./storage";

// A real client and the SDK's own sync and encryption, against a made-up
// homeserver and a stand-in for the app. The library here is upstream's, which
// can't keep its keys elsewhere: it gets a store in memory, and the tests make
// its calls to the app themselves. src-tauri/crypto-bridge tests the real ones.

const h = vi.hoisted(() => ({ on: true, app: null as unknown as (command: string, args: unknown, options?: { headers: Record<string, string> }) => unknown, store: null as unknown, closed: 0, log: [] as string[] }));
vi.mock("./appKeysOn", () => ({ appKeysOn: () => h.on }));
vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), invoke: async (command: string, args: unknown, options?: { headers: Record<string, string> }) => h.app(command.replace("plugin:aether|", ""), args, options) }));
vi.mock("./savedRooms", () => ({
  rebuildSavedRooms: () => {},
  savedRooms: () => h.store && { store: h.store, open: async () => {}, close: async () => void h.closed++ },
}));
const { EncryptionNotStarted, startClient, stopClient, loginWithAccessToken, loginWithPassword } = await import("./session");
const { deleteCryptoStore, encryptionUnavailable } = await import("./crypto");
const { STORAGE_KEY, loadSession, readSession, retiredSessionIds, saveSession } = await import("./storage");
const { syncsHeld, keysSaved } = await import("./syncHold");

const session: Session = { id: "s1", baseUrl: "https://hs.example", userId: "@me:hs.example", accessToken: "t", deviceId: "D", keysIn: "file" };
type Bridge = (req?: Uint8Array) => Promise<Uint8Array | undefined>;
/** What the library was given to call. */
let bridge: Bridge;
/** What the app says, other than that all is well. */
let app: Record<string, (args: never) => unknown>;
let hasFile: boolean;
let serverHasKeys: boolean;
let clients: MatrixClient[];
const again = vi.fn((_why: string) => true);
const bytes = (text: string) => new TextEncoder().encode(text);

const handles = StoreHandle as unknown as { openWithKey: unknown; openBridged?: (call: Bridge) => Promise<StoreHandle> };
const openWithKey = handles.openWithKey;
const start = async () => {
  const c = await startClient(session, () => {}, "owned", undefined, again);
  clients.push(c);
  return c;
};
const settle = () => new Promise((ok) => setTimeout(ok, 50));
/** The sync requests, and what the app was told of them. */
const syncs = () => h.log.filter((l) => /sync|save/.test(l));

beforeEach(() => {
  h.on = true;
  session.deviceId = "D";
  h.log = [];
  h.closed = 0;
  app = {};
  hasFile = false;
  serverHasKeys = false;
  clients = [];
  again.mockClear();
  keysSaved("s1");
  const store = new MemoryStore();
  store.getSavedSyncToken = async () => "saved";
  store.getSavedSync = async () => ({ nextBatch: "saved", roomsData: { join: {}, invite: {}, leave: {}, knock: {} }, accountData: [] }) as never;
  store.save = async (force?: boolean) => void (force && h.log.push("save"));
  h.store = store;
  h.app = (command, args, options) => {
    h.log.push(command);
    if (app[command]) return app[command]({ ...(args as object), ...options?.headers } as never);
    if (command === "has_keys") return hasFile;
    if (command === "open_keys" && !hasFile && !(args as { mayCreate: boolean }).mayCreate) throw "MISSING: there are none";
    if (command === "open_keys") return (hasFile = true), 7;
    if (command === "call_keys") return bytes('{"Ok":null}').buffer;
  };
  localStorage.clear();
  saveSession(session);
  handles.openBridged = (call) => {
    bridge = call;
    return StoreHandle.open(null, null);
  };
  let n = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, opts?: RequestInit) => {
    const url = new URL(String(input));
    const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.pathname.endsWith("/versions")) return json({ versions: ["v1.11"] });
    if (url.pathname.endsWith("/whoami")) return json({ user_id: session.userId, device_id: "D2" });
    if (url.pathname.endsWith("/login")) return json({ user_id: session.userId, device_id: "D2", access_token: "t2" });
    if (url.pathname.endsWith("/filter")) return json({ filter_id: "f" });
    if (url.pathname.includes("/pushrules")) return json({ global: {} });
    if (url.pathname.endsWith("/keys/query")) return json({ device_keys: { [session.userId]: serverHasKeys ? { D: {} } : {} } });
    if (url.pathname.endsWith("/keys/upload")) return json({ one_time_key_counts: { signed_curve25519: 50 } });
    if (url.pathname.endsWith("/sync")) {
      h.log.push(`sync ${url.searchParams.get("since")}`);
      if (++n <= 2) return json({ next_batch: `n${n}`, rooms: {}, to_device: { events: [] }, device_one_time_keys_count: { signed_curve25519: 50 } });
      return new Promise<Response>((_, no) => opts?.signal?.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError"))));
    }
    return json({ errcode: "M_NOT_FOUND" }, 404);
  });
});
afterEach(async () => {
  // The SDK asks for the first sync before it listens for how that goes: stopped in between, nobody hears that it was aborted.
  await settle();
  await Promise.all(clients.map(stopClient));
  handles.openWithKey = openWithKey;
  delete handles.openBridged;
  vi.unstubAllGlobals();
});

it("tells the app of each sync, and saves the position before it asks for the next", async () => {
  const c = await start();
  await vi.waitFor(() => expect(syncs()).toContain("sync n2"));
  expect(syncs()).toEqual(["sync saved", "keys_sync_begins", "save", "keys_sync_ends", "sync n1", "keys_sync_begins", "save", "keys_sync_ends", "sync n2"]);
  expect(c.getCrypto()).toBeDefined();
  expect(syncsHeld(c)).toBeNull();
  // And the SDK opens other stores as ever.
  expect(handles.openWithKey).toBe(openWithKey);
});

it("makes a file only where there's none, and the server knows no keys of the device", async () => {
  const opened: unknown[] = [];
  app.open_keys = (args: { mayCreate: boolean }) => {
    opened.push(args);
    if (!hasFile && !args.mayCreate) throw "MISSING: there are none";
    return 7;
  };
  const asked = (mayCreate: boolean) => ({ session: "s1", userId: session.userId, deviceId: "D", mayCreate });
  await start();
  expect(opened).toEqual([asked(false), asked(true)]);
  hasFile = serverHasKeys = true;
  opened.length = 0;
  await start();
  expect(opened).toEqual([asked(false)]);
  hasFile = false;
  opened.length = 0;
  const c = await start();
  expect(opened).toEqual([asked(false)]);
  expect(syncsHeld(c)).toContain("are gone");
});

it.each<[string, () => void]>([
  ["the phone is still locked", () => (app.open_keys = () => Promise.reject("LATER: locked"))],
  ["the key is missing", () => (app.open_keys = () => Promise.reject("MISSING: gone"))],
  ["another process has it", () => (app.open_keys = () => Promise.reject("BUSY: taken"))],
  ["this build doesn't use the file", () => (h.on = false)],
  ["the sign-in has no device ID", () => void (session.deviceId = undefined)],
  ["the library can't use the file", () => delete handles.openBridged],
  ["the SDK opens its store some other way", () => void vi.spyOn(MatrixClient.prototype, "initRustCrypto").mockResolvedValue()],
])("neither syncs nor makes other keys when %s", async (_, wrong) => {
  const own = vi.fn();
  handles.openWithKey = own;
  wrong();
  const c = await start();
  await settle();
  expect(syncsHeld(c)).toContain("isn't fetching new messages");
  expect(encryptionUnavailable(c)).not.toBeNull();
  expect(syncs()).toEqual([]);
  expect(own).not.toHaveBeenCalled();
  // With no rooms to show, it doesn't start at all.
  h.store = null;
  await expect(start()).rejects.toThrow(EncryptionNotStarted);
});

it.each(["LATER: the phone is locked", "BUSY: taken", "BROKEN: no sense"])("doesn't take keys it can't get at for keys that aren't there: %s", async (why) => {
  const opened: boolean[] = [];
  app.open_keys = ({ mayCreate }: { mayCreate: boolean }) => {
    opened.push(mayCreate);
    throw why;
  };
  await start();
  expect(opened).toEqual([false]);
});

it("doesn't sync where the file is there but the sign-in doesn't say so", async () => {
  hasFile = true;
  const { keysIn: _, ...plain } = session;
  saveSession(plain);
  const c = await startClient(plain, () => {}, "owned", undefined, again).catch((err) => err);
  if (c instanceof MatrixClient) clients.push(c);
  await settle();
  expect(syncs()).toEqual([]);
  expect(h.log).not.toContain("open_keys");
});

it.each<[string, () => Promise<unknown>]>([
  ["the app refuses a call", () => ((app.call_keys = () => bytes('{"Err":"BROKEN: no room"}').buffer), bridge(bytes("x")).catch(() => {}))],
  ["a call doesn't get through", () => ((app.call_keys = () => Promise.reject("gone")), bridge(bytes("x")).catch(() => {}))],
  ["the library couldn't read an answer", () => bridge()],
])("once %s, asks for no sync, saves no position and answers nothing more", async (_, fail) => {
  const c = await start();
  await vi.waitFor(() => expect(syncs()).toContain("sync n2"));
  await fail();
  expect(syncsHeld(c)).toContain("couldn't save the keys");
  expect(h.closed).toBe(1);
  delete app.call_keys;
  h.log = [];
  await expect(bridge(bytes("x"))).rejects.toThrow();
  expect(h.log).toEqual([]); // Nor is the app asked.
  expect(again).not.toHaveBeenCalled(); // In a while.
});

it("doesn't ask for the next sync, nor save how far it got, if the file is lost during one", async () => {
  app.keys_sync_begins = () => void bridge();
  const c = await start();
  await settle();
  // The app needn't wait for it.
  expect(syncs()).toEqual(["sync saved", "keys_sync_begins", "keys_sync_ends"]);
  expect(syncsHeld(c)).not.toBeNull();
});

it("gives the SDK no sync that the app refuses, and starts again at once if the keys were used elsewhere", async () => {
  app.keys_sync_begins = () => Promise.reject("STALE: another process had the keys");
  const c = await start();
  await vi.waitFor(() => expect(again).toHaveBeenCalledWith("taken"));
  await settle();
  expect(syncs()).toEqual(["sync saved", "keys_sync_begins"]);
  expect(c.store.getSyncToken()).not.toBe("n1");
  expect(again).toHaveBeenCalledTimes(1);
});

it("starts again in a while if that happens over and over", async () => {
  const timer = vi.spyOn(globalThis, "setTimeout");
  const retries = () => timer.mock.calls.filter(([fn]) => String(fn).includes("unsaved"));
  app.keys_sync_begins = () => Promise.reject("STALE: another process had the keys");
  const id = session.id;
  session.id = "over-and-over";
  try {
    await start();
    await vi.waitFor(() => expect(again).toHaveBeenCalledTimes(1));
    expect(retries()).toHaveLength(0);
    const c = await start();
    await vi.waitFor(() => expect(syncsHeld(c)).not.toBeNull());
    expect(again).toHaveBeenCalledTimes(1);
    expect(retries()).toHaveLength(1);
  } finally {
    session.id = id;
    timer.mockRestore();
  }
});

it("starts again in a while if it can't at once", async () => {
  const timer = vi.spyOn(globalThis, "setTimeout");
  app.keys_sync_begins = () => Promise.reject("STALE: another process had the keys");
  const id = session.id;
  session.id = "not-at-once";
  again.mockImplementation((why) => why !== "taken");
  try {
    await start();
    await vi.waitFor(() => expect(timer.mock.calls.filter(([fn]) => String(fn).includes("unsaved"))).toHaveLength(1));
  } finally {
    again.mockImplementation(() => true);
    session.id = id;
    timer.mockRestore();
  }
});

it("sends nothing more, and answers nothing, once another call has failed meanwhile", async () => {
  const { AppKeys, gateSyncs } = await import("./appKeys");
  const open = () => AppKeys.open({ id: "s1", userId: "u", deviceId: "D" }, true, () => {});
  const url = "https://hs.example/_matrix/client/v3/sync";
  const sent = vi.fn(async () => new Response("{}"));
  let keys = await open();
  const send = gateSyncs(sent, () => keys, async () => {});
  await send(url);
  app.keys_sync_ends = () => void keys.call();
  void send(url);
  await settle();
  expect(sent).toHaveBeenCalledTimes(1);

  keys = await open();
  app.call_keys = async () => (void keys.lose("BROKEN: another"), bytes('{"Ok":1}').buffer);
  await expect(keys.call(bytes("x"))).rejects.toThrow("another");
});

it("tells the app of one sync's end before the next one's beginning", async () => {
  const { AppKeys } = await import("./appKeys");
  const keys = await AppKeys.open({ id: "s1", userId: "u", deviceId: "D" }, true, () => {});
  let told!: () => void;
  app.keys_sync_ends = () => new Promise<void>((ok) => (told = ok));
  const gaveUp = keys.syncBegins(AbortSignal.abort());
  gaveUp.catch(() => {});
  await settle();
  const next = keys.syncBegins();
  await settle();
  expect(syncs()).toEqual(["keys_sync_begins", "keys_sync_ends"]);
  told();
  await next;
  await expect(gaveUp).rejects.toThrow("Aborted");
  expect(syncs()).toEqual(["keys_sync_begins", "keys_sync_ends", "keys_sync_begins"]);
  // If that can't be told, the app may wait for good: it's over.
  app.keys_sync_ends = () => Promise.reject("gone");
  await expect(keys.syncBegins(AbortSignal.abort())).rejects.toThrow("Aborted");
  expect(keys.lost).not.toBeNull();
});

it("sends and gives nothing if the file is lost at the last moment", async () => {
  const { AppKeys, gateSyncs } = await import("./appKeys");
  const url = "https://hs.example/_matrix/client/v3/sync";
  const open = () => AppKeys.open({ id: "s1", userId: "u", deviceId: "D" }, true, () => {});
  const ended = vi.fn();
  // While it's on its way out.
  let keys = await open();
  const sent = vi.fn();
  const slow: typeof fetch = async (_, init) => {
    await settle();
    init?.signal?.throwIfAborted();
    sent();
    return new Response("{}");
  };
  gateSyncs(slow, () => keys, async () => {})(url).then(ended, ended);
  await new Promise((ok) => setTimeout(ok, 10));
  await keys.call();
  await settle();
  await settle();
  expect(sent).not.toHaveBeenCalled();
  keys = await open();
  await expect(gateSyncs(slow, () => keys, async () => {})(url, { signal: AbortSignal.abort() })).rejects.toThrow();
  expect(sent).not.toHaveBeenCalled();
  // Right after the app has answered.
  for (const command of ["keys_sync_begins", "keys_sync_ends"]) {
    keys = await open();
    const mine = keys;
    const fetched = vi.fn(async () => new Response("{}"));
    const send = gateSyncs(fetched, () => mine, async () => {});
    if (command === "keys_sync_ends") await send(url);
    const real = command === "keys_sync_begins" ? "syncBegins" : "syncEnds";
    const original = mine[real].bind(mine) as (...args: unknown[]) => Promise<void>;
    mine[real] = ((...args: unknown[]) => original(...args).then(() => void mine.lose("BROKEN: another"))) as never;
    fetched.mockClear();
    send(url).then(ended, ended);
    await settle();
    expect(fetched).toHaveBeenCalledTimes(command === "keys_sync_begins" ? 1 : 0);
  }
  expect(ended).not.toHaveBeenCalled();
});

it("passes on what isn't a sync, and why one failed", async () => {
  const { AppKeys, gateSyncs } = await import("./appKeys");
  const keys = await AppKeys.open({ id: "s1", userId: "u", deviceId: "D" }, true, () => {});
  const answer = new Response("{}");
  const send = gateSyncs(async (url) => (String(url).endsWith("/sync") ? new Response('{"errcode":"M_UNKNOWN_TOKEN"}', { status: 401 }) : answer), () => keys, async () => {});
  expect(await send("https://hs.example/_matrix/client/v3/keys/upload")).toBe(answer);
  const res = await send("https://hs.example/_matrix/client/v3/sync");
  expect([res.status, await res.json()]).toEqual([401, { errcode: "M_UNKNOWN_TOKEN" }]);
  expect(syncs()).toEqual([]);
});

it("syncs without encryption where the homeserver has none", async () => {
  const real = fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes("/keys/query") ? new Response('{"errcode":"M_UNRECOGNIZED"}', { status: 404, headers: { "Content-Type": "application/json" } }) : real(input, init)));
  const c = await start();
  await vi.waitFor(() => expect(syncs()).toContain("sync n2"));
  expect(encryptionUnavailable(c)).toContain("doesn't support encryption");
  expect(hasFile).toBe(false);
});

it.each<[string, () => void]>([
  ["a file without its key", () => ((hasFile = true), (app.open_keys = () => Promise.reject("MISSING: no key")))],
  ["had a file that's gone", () => (hasFile = false)],
  ["maybe a file", () => ((app.open_keys = () => Promise.reject("MISSING: none")), (app.has_keys = () => Promise.reject("LATER: locked")))],
])("doesn't take that for a device that never had keys, where there's %s", async (what, lose) => {
  if (what.startsWith("had")) await start();
  await settle();
  const real = fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes("/keys/query") ? new Response('{"errcode":"M_UNRECOGNIZED"}', { status: 404, headers: { "Content-Type": "application/json" } }) : real(input, init)));
  lose();
  h.log = [];
  const c = await start();
  await settle();
  expect(syncs()).toEqual([]);
  expect(syncsHeld(c)).not.toBeNull();
});

it("deletes a file whose session an earlier version forgot, but not the current one's", async () => {
  vi.stubGlobal("indexedDB", { deleteDatabase: () => { const r = new EventTarget() as EventTarget & { onsuccess?: () => void }; queueMicrotask(() => r.onsuccess?.()); return r; } });
  vi.stubGlobal("navigator", { locks: { request: (_: string, a: unknown, b?: (lock: object) => unknown) => Promise.resolve((b ?? (a as (lock: object) => unknown))({})) } });
  const removed: unknown[] = [];
  app.remove_keys = ({ session }: { session: string }) => void removed.push(session);
  const { purgeRetiredCryptoStores } = await import("./crypto");
  await purgeRetiredCryptoStores();
  expect(removed).toEqual([]);
  localStorage.removeItem(STORAGE_KEY);
  await purgeRetiredCryptoStores();
  await purgeRetiredCryptoStores();
  expect(removed).toEqual(["s1"]);
});

it("has the app wait for no sync once the file is lost to the page alone", async () => {
  const { AppKeys } = await import("./appKeys");
  const ends = () => h.log.filter((l) => l === "keys_sync_ends").length;
  const during = await AppKeys.open({ id: "s1", userId: "u", deviceId: "D" }, true, () => {});
  await during.syncBegins();
  await during.call();
  expect(ends()).toBe(1);
  const before = await AppKeys.open({ id: "s1", userId: "u", deviceId: "D" }, true, () => {});
  app.keys_sync_begins = () => void before.call();
  await expect(before.syncBegins()).rejects.toThrow();
  expect(ends()).toBe(2);
  // Also if the SDK gave up on it.
  const both = await AppKeys.open({ id: "s1", userId: "u", deviceId: "D" }, true, () => {});
  app.keys_sync_begins = () => void both.call();
  await expect(both.syncBegins(AbortSignal.abort())).rejects.toThrow();
  expect(ends()).toBe(3);
});

it("doesn't save the position as the app is put away: a sync's own save could be taken for that one", async () => {
  await start();
  await vi.waitFor(() => expect(syncs()).toContain("sync n2"));
  const before = syncs().length;
  const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  hidden.mockRestore();
  expect(syncs()).toHaveLength(before);
});

it("needs what lets one window own the device", async () => {
  const { appKeysOn } = await vi.importActual<typeof import("./appKeysOn")>("./appKeysOn");
  vi.stubGlobal("navigator", { locks: {} });
  expect(appKeysOn(true)).toBe(true);
  expect(appKeysOn()).toBe(false);
  vi.stubGlobal("navigator", {});
  expect(appKeysOn(true)).toBe(false);
});

it("passes the library's calls on, with its engine's number", async () => {
  const called = vi.fn((_: object) => bytes('{"Ok":1}').buffer);
  app.call_keys = called;
  await start();
  expect([...(await bridge(bytes("hello")))!]).toEqual([...bytes('{"Ok":1}')]);
  expect(called).toHaveBeenCalledWith(expect.objectContaining({ engine: "7", 0: "h".charCodeAt(0) }));
});

it("doesn't leave the app waiting on a sync that the SDK gave up on", async () => {
  const { AppKeys, gateSyncs } = await import("./appKeys");
  const keys = await AppKeys.open({ id: "s1", userId: "u", deviceId: "D" }, true, () => {});
  let here!: () => void;
  app.keys_sync_begins = () => new Promise<void>((ok) => (here = ok));
  const send = gateSyncs(async () => new Response("{}"), () => keys, async () => {});
  const url = "https://hs.example/_matrix/client/v3/sync";
  const ends = () => h.log.filter((l) => l === "keys_sync_ends").length;
  const [first, second] = [new AbortController(), new AbortController()];
  const one = send(url, { signal: first.signal });
  await settle();
  const one_here = here;
  first.abort();
  const two = send(url, { signal: second.signal });
  await settle();
  one_here();
  await expect(one).rejects.toThrow("Aborted");
  expect(h.log).not.toContain("keys_sync_ends"); // The second is still to come.
  second.abort();
  here();
  await expect(two).rejects.toThrow("Aborted");
  expect(ends()).toBe(1);
});

it.skip("is settled when signing in, and unreadable to earlier versions", async () => {
  localStorage.clear();
  await loginWithPassword("https://hs.example", "me", "pw");
  const raw = JSON.parse(localStorage.getItem(STORAGE_KEY)!) as Record<string, unknown>;
  expect(raw).toMatchObject({ keysIn: "file", fileToken: "t2" });
  expect(raw.accessToken).toBeUndefined();
  expect(raw.cryptoKey).toBeUndefined();
  h.on = false;
  expect(loadSession()).toMatchObject({ keysIn: "file", accessToken: "t2" });
  await loginWithPassword("https://hs.example", "me", "pw");
  expect(readSession()).toMatchObject({ accessToken: "t2", cryptoKey: expect.any(String) });
  expect(readSession()?.keysIn).toBeUndefined();
  h.on = true;
  // That device may be another app's.
  await loginWithAccessToken("https://hs.example", "t3");
  expect(readSession()?.keysIn).toBeUndefined();
});

it("deletes the file when signed out, and asks again until it's gone", async () => {
  vi.stubGlobal("indexedDB", { deleteDatabase: () => { const r = new EventTarget() as EventTarget & { onsuccess?: () => void }; queueMicrotask(() => r.onsuccess?.()); return r; } });
  // Also in a version that no longer puts keys there.
  h.on = false;
  app.remove_keys = () => Promise.reject("BUSY: taken");
  await expect(deleteCryptoStore("s1")).rejects.toThrow("taken");
  expect(retiredSessionIds()).toEqual(["s1"]);
  delete app.remove_keys;
  await deleteCryptoStore("s1");
  expect(retiredSessionIds()).toEqual([]);
  expect(h.log.filter((l) => l === "remove_keys")).toHaveLength(2);
  // And nothing is asked for sign-ins that never had one.
  await deleteCryptoStore("s2");
  expect(h.log.filter((l) => l === "remove_keys")).toHaveLength(2);
});
