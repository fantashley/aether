import { spawn, execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import * as sdk from "matrix-js-sdk";
import { StoreHandle } from "@matrix-org/matrix-sdk-crypto-wasm";
import { logger } from "matrix-js-sdk/lib/logger.js";
if (!process.env.LOG) { const log = console.log; for (const k of ["log","debug","info","warn","trace","error"]) console[k] = () => {}; globalThis.say = log; } else globalThis.say = console.log;
export const BASE = "http://127.0.0.1:18448";
const BIN = new URL("../target/release/native", import.meta.url).pathname;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(what, fn, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error("timed out: " + (what.call ? what() : what)); await sleep(25); }
}
/** A sync's first save for a sender new to us: the Olm session, with its first message (a room key) taken out but not saved yet. */
const isNewSession = (req) => { const c = JSON.parse(Buffer.from(req).toString()).SaveChanges; return !!c?.sessions.length && !c.inbound_group_sessions.length; };
/** The app's native side: one process, one key file. */
export class Native {
  engine = { refused: false }; gate = null; before = null; newSession = null; broken = false; calls = 0; bytes = 0; delay = 0; #q = []; #buf = Buffer.alloc(0);
  constructor(dir) {
    mkdirSync(dir, { recursive: true }); this.dir = dir;
    this.p = spawn(BIN, ["serve", dir], { stdio: ["pipe", "pipe", "inherit"] });
    this.p.stdout.on("data", (d) => {
      this.#buf = Buffer.concat([this.#buf, d]);
      while (this.#buf.length >= 4) {
        const n = this.#buf.readUInt32LE(0); if (this.#buf.length < 4 + n) break;
        this.#q.shift().ok(new Uint8Array(this.#buf.subarray(4, 4 + n))); this.#buf = this.#buf.subarray(4 + n);
      }
    });
    this.p.stdin.on("error", () => {}); // It was killed: "exit" answers for it.
    this.p.on("exit", (c) => { this.dead = true; for (const w of this.#q.splice(0)) w.no(new Error("native exited " + c)); });
  }
  #send(op, body = new Uint8Array()) {
    const f = Buffer.alloc(5 + body.length); f.writeUInt32LE(1 + body.length, 0); f[4] = op; f.set(body, 5);
    if (this.dead) return Promise.reject(new Error("native exited"));
    return new Promise((ok, no) => { this.#q.push({ ok, no }); this.p.stdin.write(f); });
  }
  get refused() { return this.engine.refused; }
  /** A new engine takes over; calls from any earlier one are refused. */
  begin = async () => {
    const r = JSON.parse(Buffer.from(await this.#send(4)).toString()); if (r.Err) throw new Error("native store: " + r.Err);
    const e = this.engine = { refused: false }, id = Buffer.alloc(4); id.writeUInt32LE(r.Ok);
    /** Are the keys still this engine's? Takes nothing. */
    e.owns = async () => !e.refused && this.#send(3, id).then((r) => !Buffer.from(r).toString().includes('"Err"'), () => false);
    e.call = async (req) => {
      // Any failure on either side, not only a refusal: the SDK would sync on past a key it couldn't save.
      if (!req) { e.refused = true; return; }
      this.calls++; this.bytes += req.length;
      if (this.delay) await sleep(this.delay);
      if (this.before) { const f = this.before; this.before = null; await f(); }
      if (this.gate) await this.gate;
      if (this.broken === "reply" && Buffer.from(req.subarray(0, 14)).toString() === '{"GetSessions"') return new Uint8Array(Buffer.from('{"Ok":"?"}'));
      const r = await this.#send(0, Buffer.concat([id, this.broken === "request" ? Buffer.from("?") : req]));
      if (this.newSession && isNewSession(req)) { const f = this.newSession; this.newSession = null; await f(); }
      this.bytes += r.length; return r;
    };
  };
  suspend = () => this.#send(1);
  /** As suspend and resume, but calls made meanwhile wait instead of being refused. */
  pause = async () => { this.gate = new Promise((r) => (this.open = r)); await this.suspend(); };
  unpause = async () => { const r = await this.resume(); this.gate = null; this.open(); return r; };
  resume = async () => Buffer.from(await this.#send(2)).toString("latin1");
  close = () => new Promise((r) => { this.p.once("exit", r); this.p.stdin.end(); });
}
const natives = new Map();
StoreHandle.openWithKey = async (prefix) => StoreHandle.openBridged(natives.get(prefix));
export async function register(name) {
  const r = await fetch(BASE + "/_matrix/client/v3/register", { method: "POST", body: JSON.stringify({ username: name, password: "pw-" + name, auth: { type: "m.login.dummy" } }) });
  const j = await r.json(); if (!j.access_token) throw new Error(JSON.stringify(j));
  return { userId: j.user_id, deviceId: j.device_id, accessToken: j.access_token, homeserver: BASE };
}
export async function login(name) {
  const r = await fetch(BASE + "/_matrix/client/v3/login", { method: "POST", body: JSON.stringify({ type: "m.login.password", identifier: { type: "m.id.user", user: name }, password: "pw-" + name }) });
  const j = await r.json(); return { userId: j.user_id, deviceId: j.device_id, accessToken: j.access_token, homeserver: BASE };
}
let n = 0;
/** native: a Native for bridged storage, or null for the engine's own memory store. */
export async function start(s, native, cb = {}, opts = {}) {
  const c = sdk.createClient({ baseUrl: BASE, userId: s.userId, deviceId: s.deviceId, accessToken: s.accessToken, cryptoCallbacks: cb, verificationMethods: ["m.sas.v1"], ...opts });
  const prefix = "p" + n++;
  if (native) { await native.begin(); natives.set(prefix, native.engine.call); await c.initRustCrypto({ cryptoDatabasePrefix: prefix, storageKey: new Uint8Array(32) }); }
  else await c.initRustCrypto({ useIndexedDB: false });
  await c.startClient({ initialSyncLimit: 50 });
  await until("first sync", () => c.isInitialSyncComplete());
  return c;
}
export const send = async (c, room, body) => (await until('room loaded', () => c.getCrypto().roomEncryptors[room] && c.getRoom(room).getJoinedMemberCount() > 1), c.sendMessage(room, { msgtype: "m.text", body }).then((r) => r.event_id));
export async function read(c, room, id, ms) {
  const why = () => { const e = c.getRoom(room)?.findEventById(id); return `${c.getUserId()} ${e ? e.getContent().body + " / " + e.decryptionFailureReason : "event not in timeline"}`; };
  return until(() => "reading " + id + " " + why(), () => { const e = c.getRoom(room)?.findEventById(id); return e && !e.isBeingDecrypted() && !e.isDecryptionFailure() && e.getClearContent()?.body; }, ms);
}
export async function newRoom(a, others) {
  const { room_id } = await a.createRoom({ preset: "trusted_private_chat", invite: others.map((o) => o.getUserId()), initial_state: [{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }] });
  for (const o of others) { await until("invite", () => o.getRoom(room_id)); await o.joinRoom(room_id); }
  await until("joined", () => a.getRoom(room_id)?.getJoinedMemberCount() === others.length + 1);
  for (const c of [a, ...others]) await until('encryption on', () => c.getCrypto().roomEncryptors[room_id]);
  return room_id;
}
/** Run the extension's stand-in. */
export function notify(s, dir, room, event) {
  mkdirSync(dir, { recursive: true }); const f = dir + "/session.json"; writeFileSync(f, JSON.stringify(s));
  return new Promise((r) => execFile(BIN, ["notify", f, dir, room, event], { timeout: 40000 }, (e, out, err) => r(out ? JSON.parse(out) : { failed: (err || String(e)).slice(-400) })));
}
export { sdk };
