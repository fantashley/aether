// The notification extension: another process, on the app's own keys.
import { Native, register, start, send, read, newRoom, until, sleep, notify } from "./lib.mjs";
// The SDK tries again in the background; a page only logs these.
process.on("unhandledRejection", (e) => { if (!/NOT OWNER|STALE|native exited/.test(String(e))) { say("FAIL", e); process.exit(1); } });
const tag = Date.now().toString(36) + "x" + (process.env.W ?? ""), D = new URL(`../data/${tag}`, import.meta.url).pathname + "/a";
let ok = 0, bad = 0; const check = (c, w, x) => { c ? ok++ : bad++; say(c ? "PASS" : "FAIL", w, c && !x ? "" : JSON.stringify(x)); };
const sa = await register("alice" + tag), sb = await register("bob" + tag);
let n = new Native(D), a = await start(sa, n); const b = await start(sb, null);
const room = await newRoom(a, [b]);
await read(a, room, await send(b, room, "warm up")); await read(b, room, await send(a, room, "warm up too"));
const fresh = async (text) => { await b.getCrypto().forceDiscardSession(room); return send(b, room, text); };

// Aether suspended with its engine alive, as iOS leaves it: only syncing stops.
const old = a; old.syncApi.stop(); await sleep(150);
await old.getCrypto().forceDiscardSession(room); // So the burst makes and saves a new key.
const burst = Array.from({ length: 5 }, (_, i) => send(old, room, "burst " + i).then((id) => id, () => null));
await burst[0]; await n.suspend(); // Among the burst's storage calls.
const early = await old.getCrypto().olmMachine.roomKeyCounts().then(() => "answered", (e) => String(e));
check(/NOT OWNER|STALE/.test(early), "once suspended, a live engine is refused", early.slice(0, 90));
const e1 = await fresh("secret while closed");
const r1 = await notify(sa, D, room, e1);
check(r1.body === "secret while closed", "extension reads a message whose key came while Aether was closed", r1);
const back = await n.resume();
check(back.includes("STALE"), "on return, the live engine is told it is out of date", back.slice(0, 90));
const writes = await Promise.allSettled([old.getCrypto().olmMachine.setRoomSettings(new (await import("@matrix-org/matrix-sdk-crypto-wasm")).RoomId(room), new (await import("@matrix-org/matrix-sdk-crypto-wasm")).RoomSettings()), old.getCrypto().olmMachine.roomKeyCounts()]);
check(writes.every((w) => w.status === "rejected" && String(w.reason).includes("STALE")), "and it can neither write nor read", writes.map((w) => String(w.reason ?? w.status).slice(0, 60)));
const sent = (await Promise.all(burst)).filter(Boolean);
let whole = 0; for (const id of sent) if (await read(b, room, id).catch(() => null)) whole++;
check(whole === sent.length, `Bob reads all ${sent.length} of 5 messages that got out as it was suspended`);

// A new engine on the same native side, with the old one still about.
a = await start(sa, n);
const late = await old.getCrypto().olmMachine.roomKeyCounts().then(() => "answered", (e) => String(e)); old.stopClient();
check(late.includes("STALE"), "a late call from the old engine is refused, with a new one at work", late.slice(0, 90));
let kept = 0; for (const id of sent) if (await read(a, room, id).catch(() => null)) kept++;
check(sent.length > 0 && kept === sent.length, "and the new one has the key they were sent with");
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
check(r4.busy === true, "a push while Aether is open: the extension leaves the keys alone", r4);
check((await read(a, room, e4)) === "while open" && (await read(b, room, await send(a, room, "still fine"))) === "still fine", "and Aether carries on");

// Aether's process frozen for longer than any lease, then let go.
await a.getCrypto().forceDiscardSession(room);
const busy = Array.from({ length: 6 }, (_, i) => send(a, room, "busy " + i)); await sleep(15); n.p.kill("SIGSTOP"); const frozen = send(a, room, "thawed"); await sleep(7000);
const r7 = await notify(sa, D, room, e4); n.p.kill("SIGCONT");
check(r7.busy === true && (await read(b, room, await frozen)) === "thawed" && (await Promise.all(busy.map(async (m, i) => (await read(b, room, await m)) === "busy " + i))).every(Boolean), "frozen 7 s at work on the keys: still its own, and its writes stand", r7);

// iOS kills the app without warning, holding the keys.
n.p.kill("SIGKILL"); a.stopClient(); const e5 = await fresh("after a kill"); const r5 = await notify(sa, D, room, e5);
check(r5.body === "after a kill", "killed holding the keys: the extension gets them at the first try", { ms: r5.totalMs });
n = new Native(D); a = await start(sa, n);
check((await read(a, room, e5)) === "after a kill" && (await read(b, room, await send(a, room, "alive"))) === "alive", "and so does Aether");
check((await read(a, room, await frozen)) === "thawed", "with the key it was saving when frozen");
// Push rules on the decrypted text: a mention.
a.stopClient(); await n.close(); await b.getCrypto().forceDiscardSession(room);
const m = await b.sendMessage(room, { msgtype: "m.text", body: "hey you", "m.mentions": { user_ids: [sa.userId] } });
const r6 = await notify(sa, D, room, m.event_id); check(r6.mention === true && r6.body === "hey you", "the extension can tell a mention", r6);
say(`${ok} passed, ${bad} failed`); process.exit(bad ? 1 : 0);
