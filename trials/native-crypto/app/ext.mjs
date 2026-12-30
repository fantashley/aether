// The notification extension: another process, on the app's own keys.
import { Native, register, start, send, read, newRoom, until, sleep, notify } from "./lib.mjs";
const tag = Date.now().toString(36) + "x", D = new URL(`../data/${tag}`, import.meta.url).pathname + "/a";
let ok = 0, bad = 0; const check = (c, w, x) => { c ? ok++ : bad++; say(c ? "PASS" : "FAIL", w, c && !x ? "" : JSON.stringify(x)); };
const sa = await register("alice" + tag), sb = await register("bob" + tag);
let n = new Native(D), a = await start(sa, n); const b = await start(sb, null);
const room = await newRoom(a, [b]);
await read(a, room, await send(b, room, "warm up")); await read(b, room, await send(a, room, "warm up too"));
const fresh = async (text) => { await b.getCrypto().forceDiscardSession(room); return send(b, room, text); };

// App suspended, still in memory. The key for this message is new.
a.stopClient(); await sleep(150); await n.suspend();
const e1 = await fresh("secret while closed");
const r1 = await notify(sa, D, room, e1);
check(r1.body === "secret while closed", "extension reads a message whose key came while Aether was closed", r1);
const back = await n.resume();
check(back.includes("STALE"), "the suspended engine is refused its old state on return", back.slice(0, 90));
await n.close();

n = new Native(D); a = await start(sa, n);
check((await read(a, room, e1)) === "secret while closed", "Aether, reopened, reads it too");
const e2 = await send(b, room, "same key, later"); check((await read(a, room, e2)) === "same key, later", "and the next one with that key");
const e3 = await send(a, room, "reply"); check((await read(b, room, e3)) === "reply", "and can reply");

// Take turns repeatedly, new keys each time.
let good = 0; const times = [], mem = []; const ROUNDS = +(process.env.ROUNDS ?? 8);
for (let i = 0; i < ROUNDS; i++) {
  a.stopClient(); await sleep(100); await n.close();
  const x = await fresh("ext " + i); const r = await notify(sa, D, room, x); times.push(r.totalMs); mem.push(r.memory);
  const x2 = await send(b, room, "ext2 " + i); const q = await notify(sa, D, room, x2);
  n = new Native(D); a = await start(sa, n);
  const y = await fresh("app " + i), z = await send(a, room, "out " + i);
  const got = [r.body, q.body, await read(a, room, x).catch(String), await read(a, room, x2).catch(String), await read(a, room, y).catch(String), await read(b, room, z).catch(String)];
  if (JSON.stringify(got) === JSON.stringify(["ext " + i, "ext2 " + i, "ext " + i, "ext2 " + i, "app " + i, "out " + i])) good++; else say("round", i, JSON.stringify(got), JSON.stringify([r, q]));
}
check(good === ROUNDS, `${good} of ${ROUNDS} rounds of app and extension taking turns`, { extensionMs: times, memory: mem[0] });

// A push while Aether is open: the extension must leave the keys alone.
const e4 = await fresh("while open"); const r4 = await notify(sa, D, room, e4);
say("INFO extension while Aether is open:", JSON.stringify(r4));
check((await read(a, room, e4)) === "while open" && (await read(b, room, await send(a, room, "still fine"))) === "still fine", "a push while Aether is open does it no harm");

// iOS kills the app without warning, holding the lock.
n.p.kill("SIGKILL"); a.stopClient(); const e5 = await fresh("after a kill"); let r5, tries = 0;
do { r5 = await notify(sa, D, room, e5); tries++; } while (r5.body !== "after a kill" && tries < 20);
check(r5.body === "after a kill", "after the app is killed holding the lock, the extension recovers", { tries, ms: r5.totalMs });
n = new Native(D); a = await start(sa, n);
check((await read(a, room, e5)) === "after a kill" && (await read(b, room, await send(a, room, "alive"))) === "alive", "and so does Aether");
// Push rules on the decrypted text: a mention.
a.stopClient(); await n.close(); await b.getCrypto().forceDiscardSession(room);
const m = await b.sendMessage(room, { msgtype: "m.text", body: "hey you", "m.mentions": { user_ids: [sa.userId] } });
const r6 = await notify(sa, D, room, m.event_id); check(r6.mention === true && r6.body === "hey you", "the extension can tell a mention", r6);
say(`${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
