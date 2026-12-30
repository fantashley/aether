// Cost of storage calls, with a delay added to each to stand in for iOS.
import { Native, register, start, send, read, newRoom, until, sleep } from "./lib.mjs";
const tag = Date.now().toString(36) + "p", ms = (t) => Math.round(performance.now() - t);
const med = (v) => v.sort((x, y) => x - y)[v.length >> 1];
async function run(label, delay) {
  const sa = await register("alice" + tag + label.replace(/\W/g,"")), sb = await register("bob" + tag + label.replace(/\W/g,""));
  const n = delay === null ? null : new Native(new URL(`../data/${tag}/${label}`, import.meta.url).pathname); if (n) n.delay = delay;
  let t = performance.now(); const a = await start(sa, n); const opened = ms(t); const b = await start(sb, null); const room = await newRoom(a, [b]);
  const c0 = () => n?.calls ?? 0; let k = c0(); t = performance.now(); await send(a, room, "first"); const first = ms(t), firstCalls = c0() - k;
  const s = [], sc = []; for (let i = 0; i < 15; i++) { k = c0(); t = performance.now(); await send(a, room, "m" + i); s.push(ms(t)); sc.push(c0() - k); }
  // Decrypt alone: 200 messages at once, 20 keys.
  const ev = []; for (let i = 0; i < 200; i++) { if (i % 10 === 0) await b.getCrypto().forceDiscardSession(room); ev.push(await send(b, room, "d" + i)); }
  await until("all in", () => ev.every((e) => a.getRoom(room).findEventById(e)), 20000); await read(a, room, ev.at(-1)); await sleep(200);
  const { MatrixEvent } = await import("matrix-js-sdk"); const raw = ev.map((e) => a.getRoom(room).findEventById(e).event);
  k = c0(); t = performance.now(); await Promise.all(raw.map((r) => new MatrixEvent({ ...r, content: { ...r.content } }).attemptDecryption(a.getCrypto()))); const dec = ms(t), decCalls = c0() - k;
  k = c0(); t = performance.now(); for (const r of raw.slice(0, 20)) await new MatrixEvent({ ...r }).attemptDecryption(a.getCrypto()); const one = ms(t) / 20, oneCalls = (c0() - k) / 20;
  a.stopClient(); b.stopClient(); if (n) await n.close();
  return { label, opened, firstSend: first, firstCalls, send: med(s), sendCalls: med(sc), decrypt200: dec, decCalls, decryptOne: +one.toFixed(1), oneCalls };
}
const out = []; for (const [l, d] of [["memory", null], ["bridge+0ms", 0], ["bridge+2ms", 2], ["bridge+5ms", 5]]) out.push(await run(l, d));
for (const o of out) say(JSON.stringify(o)); process.exit(0);
