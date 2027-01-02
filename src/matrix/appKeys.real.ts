import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFailed, vi } from "vitest";
import { createClient, type MatrixClient, MemoryStore, SyncAccumulator } from "matrix-js-sdk";
import type { Session } from "./storage";

// Run by scripts/realKeys.ts. Around each way to lose the keys' file, one
// account's Aether is sent a message by another's client, whose key comes in
// just then. The homeserver forgets a key once Aether asks for what's after it,
// so if Aether hadn't saved it, it can never read that message.

const env = process.env as Record<"AETHER_KEYS_APP" | "AETHER_KEYS_DIR" | "AETHER_KEYS_HOMESERVER", string>;
const HS = env.AETHER_KEYS_HOMESERVER;

/** src-tauri/keeper/examples/app.rs: one process that uses the keys. */
class App {
  readonly #p: ChildProcessWithoutNullStreams;
  #n = 0;
  dead = false;
  #buf = Buffer.alloc(0);
  readonly #asked = new Map<number, { ok: (body: Buffer) => void; no: (why: string) => void }>();
  /** What becomes of a storage call on its way there, and of its answer. */
  request = (body: Uint8Array) => body;
  reply = (_request: Uint8Array, body: Buffer) => body;

  constructor(readonly dir: string) {
    this.#p = spawn(env.AETHER_KEYS_APP, [dir], { stdio: ["pipe", "pipe", "pipe"] });
    this.#p.stderr.pipe(process.stderr);
    this.#p.stdin.on("error", () => {});
    this.#p.stdout.on("data", (d: Buffer) => {
      this.#buf = Buffer.concat([this.#buf, d]);
      while (this.#buf.length >= 4) {
        const end = 4 + this.#buf.readUInt32LE(0);
        if (this.#buf.length < end) break;
        const asked = this.#asked.get(this.#buf.readUInt32LE(4));
        this.#asked.delete(this.#buf.readUInt32LE(4));
        const body = Buffer.from(this.#buf.subarray(9, end));
        if (this.#buf[8]) asked?.no(body.toString());
        else asked?.ok(body);
        this.#buf = this.#buf.subarray(end);
      }
    });
    void this.tell("come"); // It's in the foreground.
  }
  #ask(name: string, body: Uint8Array): Promise<Buffer> {
    // Killed, the page went with it.
    if (this.dead) return new Promise(() => {});
    const n = this.#n++;
    const head = Buffer.alloc(9 + name.length);
    head.writeUInt32LE(5 + name.length + body.length, 0);
    head.writeUInt32LE(n, 4);
    head[8] = name.length;
    head.write(name, 9);
    return new Promise((ok, no) => {
      this.#asked.set(n, { ok, no });
      this.#p.stdin.write(Buffer.concat([head, body]));
    });
  }
  tell = async (name: string, args: object = {}) => JSON.parse((await this.#ask(name, Buffer.from(JSON.stringify(args)))).toString()) as unknown;
  invoke = async (command: string, args: unknown, options?: { headers: Record<string, string> }) => {
    const name = command.replace("plugin:aether|", "");
    note(name, name === "call_keys" ? Buffer.from(args as Uint8Array).toString("latin1") : "");
    if (name !== "call_keys") return this.tell(name, args as object);
    const engine = Buffer.alloc(4);
    engine.writeUInt32LE(Number(options!.headers.engine));
    const req = args as Uint8Array;
    return new Uint8Array(this.reply(req, await this.#ask(name, Buffer.concat([engine, this.request(req)])))).buffer;
  };
  async kill() {
    this.dead = true;
    if (this.#p.exitCode !== null || this.#p.signalCode !== null) return;
    const gone = new Promise((ok) => this.#p.once("exit", ok));
    this.#p.kill("SIGKILL");
    await gone;
  }
}

// `gated`: whether Aether stops syncing once it can't save keys.
const h = vi.hoisted(() => ({ app: null as unknown as { invoke: (...args: never[]) => unknown }, saved: null as unknown, gated: true }));
vi.mock("./appKeysOn", () => ({ appKeysOn: () => true }));
vi.mock("./appKeys", async (real) => {
  const actual = await real<typeof import("./appKeys")>();
  return { ...actual, gateSyncs: ((send, file, save) => { const gated = actual.gateSyncs(send, file, save); return (...args) => (h.gated ? gated : send)(...args); }) satisfies typeof actual.gateSyncs };
});
vi.mock("./syncHold", async (real) => {
  const actual = await real<typeof import("./syncHold")>();
  return { ...actual, holdSyncs: ((...args) => void (h.gated && actual.holdSyncs(...args))) satisfies typeof actual.holdSyncs };
});
vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), invoke: async (...args: never[]) => h.app.invoke(...args) }));
vi.mock("./savedRooms", () => ({ rebuildSavedRooms: () => {}, savedRooms: () => h.saved }));
const { signOut, startClient, stopClient } = await import("./session");
const { encryptionUnavailable, purgeRetiredCryptoStores } = await import("./crypto");
const { syncsHeld } = await import("./syncHold");
const { saveSession } = await import("./storage");

/**
 * What Aether has on disk of its rooms, across its restarts. The SDK saves them
 * every few minutes by itself, right after a sync: here, after each one while
 * that's `due`. As savedRooms.ts, it writes nothing once it's closed.
 */
class Rooms {
  due = false;
  saved: ReturnType<SyncAccumulator["getJSON"]> | null = null;
  open() {
    const page = app;
    let closed = false;
    const store = new MemoryStore();
    const all = new SyncAccumulator();
    const was = this.saved && structuredClone(this.saved);
    if (was) all.accumulate({ next_batch: was.nextBatch, rooms: was.roomsData, account_data: { events: was.accountData } } as never, true);
    store.getSavedSync = async () => was && structuredClone(was);
    store.getSavedSyncToken = async () => was?.nextBatch ?? null;
    store.setSyncData = async (data) => all.accumulate(structuredClone(data));
    store.wantsSave = () => this.due;
    store.save = async (force) => void ((force || this.due) && !closed && !page.dead && (this.saved = structuredClone(all.getJSON(true))));
    return { store, open: async () => {}, close: async () => void (closed = h.gated) };
  }
}

let n = 0;
let rooms: Rooms;
let session: Session;
let dir: string;
let app: App;
let apps: App[];
let me: MatrixClient;
let clients: MatrixClient[];
let starting: AbortController | undefined;
let bob: MatrixClient;
let room: string;
/** Called with Aether's next sync that has a key in it, before Aether gets it. */
let onKey: (() => unknown) | null;
/** How many keys the homeserver has given Aether, and how far the sync with the last one goes. */
let keys: number;
let keyUpTo: string;
/** Resolves once what `onKey` began is over, as it was meant to. */
let over: Promise<unknown>;
/** What happened, for when a test fails. */
let log: string[];
const note = (...what: unknown[]) => void log.push(`${Math.round(performance.now())} ${what.join(" ")}`.slice(0, 160));
const again = vi.fn((_why: string) => true);

const until = <T>(what: () => T, ms = 15_000) => vi.waitFor(() => { const v = what(); expect(v).toBeTruthy(); return v as NonNullable<T>; }, { timeout: ms, interval: 25 });
const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function register(name: string) {
  const r = await realFetch(`${HS}/_matrix/client/v3/register`, { method: "POST", body: JSON.stringify({ username: name, password: `pw-${name}`, auth: { type: "m.login.dummy" } }) });
  return (await r.json()) as { user_id: string; device_id: string; access_token: string };
}
const realFetch = fetch;
function launch() {
  app = new App(dir);
  apps.push(app);
  h.app = app as never;
}
async function start() {
  h.saved = rooms.open();
  again.mockClear();
  // One that was stopped may still ask.
  const mine = new AbortController();
  starting?.abort();
  starting = mine;
  me = await startClient(session, () => {}, "owned", undefined, (why) => mine.signal.aborted || again(why));
  clients.push(me);
}
/** As Aether recovers by itself (App.tsx): another client, in the same page and with the same keeper. */
async function startAgain() {
  app.request = (req) => req;
  app.reply = (_, body) => body;
  await stopClient(me);
  await start();
}
/** As iOS ends Aether and the person opens it again. */
async function reopen(gated = true) {
  note("is ended");
  await app.kill();
  void stopClient(me); // Its page is gone too, whatever it was waiting for.
  onKey = null;
  h.gated = gated;
  launch();
  await start();
}
/** Another process reads the keys, as the notification extension will. */
async function another() {
  const other = new App(dir);
  apps.push(other);
  await other.tell("open_keys", { session: session.id, userId: session.userId, deviceId: session.deviceId, mayCreate: false });
  expect(await other.tell("leave", { within: 5_000 })).toBe("ready");
}
/** Send with a new key, so this message needs it. */
async function send(body: string, from = bob) {
  await until(() => from.getRoom(room)?.getJoinedMemberCount() === 2 && from.getRoom(room)?.hasEncryptionStateEvent());
  await from.getCrypto()!.forceDiscardSession(room);
  const { event_id } = await from.sendMessage(room, { msgtype: "m.text", body } as never);
  note("was sent", event_id);
  return event_id;
}
const read = (id: string, by = me, ms?: number) =>
  until(() => {
    const e = by.getRoom(room)?.findEventById(id);
    return e && !e.isBeingDecrypted() && !e.isDecryptionFailure() && (e.getClearContent()?.body as string | undefined);
  }, ms);
const unreadable = async (id: string) => {
  await until(() => me.getRoom(room)?.findEventById(id)?.isDecryptionFailure());
  await expect(read(id, me, 3_000)).rejects.toThrow();
};

beforeEach(async () => {
  log = [];
  onTestFailed(() => void process.stderr.write(`${log.join("\n")}\n`));
  const tag = `${Date.now().toString(36)}${n++}`;
  dir = join(env.AETHER_KEYS_DIR, tag);
  [rooms, apps, clients, onKey, keys, over, h.gated] = [new Rooms(), [], [], null, 0, Promise.resolve(), true];
  const [mine, other] = await Promise.all([register(`me${tag}`), register(`bob${tag}`)]);
  session = { id: tag, baseUrl: HS, userId: mine.user_id, accessToken: mine.access_token, deviceId: mine.device_id, keysIn: "file" };
  localStorage.clear();
  saveSession(session);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes("/sync") || new Headers(init?.headers).get("Authorization") !== `Bearer ${session.accessToken}`) return realFetch(input, init);
    const since = new URL(String(input)).searchParams.get("since");
    note("asks for what's after", since);
    const res = await realFetch(input, init);
    const got = (await res.clone().json()) as { next_batch: string; rooms?: object; to_device?: { events?: unknown[] } };
    note("gets what's after", since, "up to", got.next_batch, "with", got.to_device?.events?.length ?? 0, "to the device and", JSON.stringify(got.rooms ?? {}).match(/\$[\w-]{43}/g) ?? "no events");
    if (got.to_device?.events?.length) {
      keys += got.to_device.events.length;
      keyUpTo = got.next_batch;
      const act = onKey;
      onKey = null;
      await act?.();
    }
    return res;
  });
  launch();
  await start();
  await until(() => me.isInitialSyncComplete() && me.getSyncState() === "SYNCING");
  bob = createClient({ baseUrl: HS, userId: other.user_id, deviceId: other.device_id, accessToken: other.access_token });
  await bob.initRustCrypto({ useIndexedDB: false });
  await bob.startClient();
  const made = await me.createRoom({ preset: "trusted_private_chat" as never, invite: [other.user_id], initial_state: [{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }] });
  room = made.room_id;
  await until(() => bob.getRoom(room));
  await bob.joinRoom(room);
  await until(() => me.getRoom(room)?.getJoinedMemberCount() === 2);
  // They know each other from here on.
  expect(await read(await send("hello"))).toBe("hello");
});
afterEach(async () => {
  bob.stopClient();
  await Promise.all(apps.map((a) => a.kill()));
  for (const c of clients) void stopClient(c);
  vi.unstubAllGlobals();
});

it("reads and sends, also after Aether was ended", async () => {
  const before = await send("before");
  expect(await read(before)).toBe("before");
  const device = await me.getCrypto()!.getOwnDeviceKeys();
  await sleep(500);
  await reopen();
  expect(await me.getCrypto()!.getOwnDeviceKeys()).toEqual(device);
  expect(await read(before)).toBe("before");
  expect(await read(await send("after"))).toBe("after");
  expect(await read(await send("mine", me), bob)).toBe("mine");
  expect(again).not.toHaveBeenCalled();
});

it("carries on after being away with nothing else at the keys", async () => {
  expect(await app.tell("leave", { within: 5_000 })).toBe("ready");
  const id = await send("while away");
  await sleep(500);
  expect(keys).toBe(2);
  await app.tell("come");
  expect(await read(id)).toBe("while away");
  expect(again).not.toHaveBeenCalled();
});

/** What happens as a key comes in. */
const ways: Record<string, () => unknown> = {
  "another process used the keys while Aether was away": async () => {
    expect(await app.tell("leave", { within: 5_000 })).toBe("ready");
    await another();
    await app.tell("come");
  },
  "the app can't make out what it's to save": () => void (app.request = () => new TextEncoder().encode("?")),
  // To what it asks before it saves one. The library doesn't tell the SDK of this.
  "Aether can't make out the app's answer": () => void (app.reply = (req, body) => (Buffer.from(req).includes('"GetInbound"') ? Buffer.from('{"Ok":"?"}') : body)),
  "the keys are let go before they're saved, and another process used them": () => {
    over = new Promise((ok, no) => {
      app.request = (req) => {
        app.request = (r) => r;
        const letGo = async () => {
          // Without the gate, it doesn't know of a sync to wait for.
          expect(await app.tell("leave", { within: 0 })).toBe(h.gated ? "cut off" : "ready");
          await another();
          await app.tell("come");
        };
        letGo().then(ok, no);
        return req;
      };
    });
  },
};
it.each([startAgain, reopen].flatMap((recover) => Object.keys(ways).map((what) => [what, recover === reopen ? "it's ended" : "it starts again by itself", recover] as const)))("loses no key when %s, and %s", async (what, _, recover) => {
  rooms.due = true;
  onKey = ways[what]!;
  const id = await send("just then");
  await until(() => again.mock.calls.length);
  await over;
  // Long enough to ask for what's next, which it mustn't.
  await sleep(1_000);
  await recover();
  expect(syncsHeld(me)).toBeNull();
  expect(await read(id)).toBe("just then");
  // It hadn't been saved, so the homeserver had to give it again.
  expect(keys).toBe(3);
});
it.each(Object.keys(ways))("(and would, if it synced on, when %s)", async (what) => {
  await sleep(500);
  await reopen(false);
  await until(() => me.getSyncState() === "SYNCING");
  onKey = ways[what]!;
  const id = await send("just then");
  await until(() => keys === 2);
  await over;
  await sleep(1_000);
  await reopen();
  await unreadable(id);
  expect(keys).toBe(2);
});

it("loses no key when it's ended as it's about to save one", async () => {
  rooms.due = true;
  over = new Promise<void>((ok) => {
    onKey = () => {
      app.request = (req) => {
        // The one with the room's key in it, which the app never gets.
        const text = Buffer.from(req).toString("latin1");
        if (!text.includes('{"SaveChanges"') || text.includes('"inbound_group_sessions":[]')) return req;
        void app.kill().then(ok);
        return new Uint8Array();
      };
    };
  });
  const id = await send("just then");
  await over;
  await reopen();
  expect(await read(id)).toBe("just then");
  expect(keys).toBe(3);
});

it("finishes a sync before it lets go of the keys", async () => {
  let left: unknown;
  over = new Promise<void>((ok) => {
    onKey = () => {
      app.request = (req) => {
        app.request = (r) => r;
        void app.tell("leave", { within: 5_000 }).then((how) => ok(void (left = { how, savedUpTo: rooms.saved?.nextBatch })));
        return req;
      };
    };
  });
  const id = await send("just then");
  await over;
  expect(left).toEqual({ how: "ready", savedUpTo: keyUpTo });
  await another();
  await app.tell("come");
  const next = await send("and another"); // For Aether to notice by.
  await until(() => again.mock.calls.length);
  const before = keys;
  await reopen();
  expect(await read(id)).toBe("just then");
  expect(await read(next)).toBe("and another");
  // It had been saved: only the other one's came after that.
  expect(keys - before).toBe(1);
});

it.each([
  ["file", "keys", "chain"],
  ["file's key", "chain", "keys"],
])("neither syncs nor makes other keys once the %s is gone", async (_, gone, left) => {
  const query = async () => JSON.stringify((await bob.downloadKeysForUsers([session.userId])).device_keys);
  // All but the locks and logs, which opening it touches.
  const files = (of: string) => readdirSync(join(dir, of), { recursive: true, encoding: "utf8" }).filter((f) => of === "chain" || f.endsWith(".sqlite3")).sort().map((f) => [f, readFileSync(join(dir, of, f)).toString("base64")]);
  const published = await query();
  await app.kill();
  const before = files(left);
  rmSync(join(dir, gone), { recursive: true, force: true });
  await reopen();
  await send("nobody reads this");
  await sleep(1_000);
  expect(encryptionUnavailable(me)).toContain("are gone");
  expect(syncsHeld(me)).not.toBeNull();
  expect(keys).toBe(1);
  expect(await query()).toBe(published);
  expect(await app.tell("has_keys", { session: session.id })).toBe(gone !== "keys");
  expect(existsSync(join(dir, "chain", session.id))).toBe(gone !== "chain");
  expect(files(left)).toEqual(before);
});

it("leaves no keys behind after signing out", async () => {
  expect(existsSync(join(dir, "chain", session.id))).toBe(true);
  vi.stubGlobal("navigator", { locks: { request: (_: string, a: unknown, b?: (lock: object) => unknown) => Promise.resolve((b ?? (a as (lock: object) => unknown))({})) } });
  vi.stubGlobal("indexedDB", { deleteDatabase: () => { const r = new EventTarget() as EventTarget & { onsuccess?: () => void }; queueMicrotask(() => r.onsuccess?.()); return r; } });
  await signOut(me, session);
  await purgeRetiredCryptoStores();
  expect(readdirSync(join(dir, "chain"))).toEqual([]);
  expect(await app.tell("has_keys", { session: session.id })).toBe(false);
});
