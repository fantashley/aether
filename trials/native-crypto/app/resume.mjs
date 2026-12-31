// Losing the keys around a sync, with the sync position saved as Aether does.
// back: Aether returns after the extension used the keys, a response on its way.
// mid: the keys are let go after a response was accepted, before it's stored.
// fail, reply: native can't read the requests, or the page an answer, as after
// an update of one side only. The engine hides the second kind from the SDK.
// quiet: Aether is away and back with no push between, its calls held meanwhile.
// new: Aether is sent to the background in the middle of a sync, just after the
// engine saved a new sender's session and before it saved the room key that came
// in its first message. It can't decrypt that message twice. "cut" lets the keys
// go right there; otherwise the sync is finished first.
// guard: a client that lost the keys accepts, asks for and saves no sync.
import { Native, register, start, send, read, newRoom, until, sleep, notify, sdk } from "./lib.mjs";
import { SyncAccumulator } from "matrix-js-sdk/lib/sync-accumulator.js";
process.on("unhandledRejection", (e) => { if (!/NOT OWNER|STALE|bridge encoding/.test(String(e))) { say("FAIL", e); process.exit(1); } });
class Saved extends sdk.MemoryStore {
  acc = new SyncAccumulator(); has = false;
  guard = () => true;
  synced = () => {};
  setSyncData(d) { this.synced(); if (!this.guard()) return Promise.resolve(); this.acc.accumulate(structuredClone(d)); this.has = true; return Promise.resolve(); }
  getSavedSync() { return Promise.resolve(this.has ? structuredClone(this.acc.getJSON(true)) : null); }
  getSavedSyncToken() { return Promise.resolve(this.has ? this.acc.getNextBatchToken() : null); }
}
async function run(mode, guard, cut = false) {
  const tag = Date.now().toString(36) + mode + (guard ? "g" : "n") + (cut ? "c" : ""), D = new URL(`../data/${tag}`, import.meta.url).pathname + "/a";
  const sa = await register("alice" + tag), sb = await register("bob" + tag); let saved = new Saved();
  let n = new Native(D), frozen = null, thaw, dropped = 0, taken = 0, armed = false, busy = null, away = null; const never = () => (dropped++, new Promise(() => {}));
  let mine; // This client's engine, whatever starts later.
  if (guard) saved.guard = () => !mine?.refused;
  const fetchFn = async (u, o) => {
    if (!String(u).includes("/sync")) return fetch(u, o);
    mine ??= n.engine;
    if (guard && mine.refused) return never(); // Asking again would confirm the last.
    const r = await fetch(u, o);
    if (frozen) await frozen;
    if (guard && !(await mine.owns())) return never();
    // Until the SDK saves its position, it's still taking this one in.
    busy = new Promise((r) => (saved.synced = r));
    if (armed && (await r.clone().json()).to_device?.events?.length) { armed = false; if (mode === "fail") n.broken = "request"; else if (mode === "reply") n.broken = "reply"; else if (mode === "new") n.newSession = () => {
      frozen = new Promise((r) => (thaw = r)); // No further response is taken in.
      if (cut) return (away = n.suspend());
      away = busy.then(() => n.suspend()); // Not awaited: this save is part of that sync.
    }; else n.before = () => n.suspend(); }
    taken++; return r;
  };
  let a = await start(sa, n, {}, { store: saved, fetchFn }); const b = await start(sb, null);
  const room = await newRoom(a, [b]); if (mode !== "new") await read(a, room, await send(b, room, "before"));
  if (mode === "reply") { // Reopened, so the engine has to ask for what it had in memory.
    a.stopClient(); await sleep(100); await n.close();
    const s = new Saved(); s.acc = saved.acc; s.has = true; s.guard = saved.guard; saved = s;
    n = new Native(D); mine = undefined; a = await start(sa, n, {}, { store: saved, fetchFn });
  }
  let e1 = null, r1 = { body: "pushed" };
  if (mode === "back") {
    // iOS freezes Aether mid-poll. A push runs the extension; a later message has none.
    frozen = new Promise((r) => (thaw = r)); await n.suspend();
    await b.getCrypto().forceDiscardSession(room); e1 = await send(b, room, "pushed"); r1 = await notify(sa, D, room, e1);
  } else if (mode === "quiet") {
    const out = Array.from({ length: 4 }, (_, i) => send(a, room, "out " + i)); await sleep(15);
    frozen = new Promise((r) => (thaw = r)); await n.pause(); const held = send(a, room, "held");
    await b.getCrypto().forceDiscardSession(room); const e = await send(b, room, "while away"); await sleep(500);
    const back = await n.unpause(); thaw();
    const got = [back.includes('"Ok"'), await read(a, room, e, 4000).catch(() => null), await read(b, room, await held).catch(() => null)];
    for (const [i, m] of out.entries()) got.push((await read(b, room, await m).catch(() => null)) === "out " + i);
    a.stopClient(); b.stopClient(); await n.close(); return { got, refused: n.refused };
  } else armed = true;
  taken = 0; await b.getCrypto().forceDiscardSession(room); const e2 = await send(b, room, "not pushed");
  if (mode === "back") { await n.resume(); thaw(); }
  if (mode === "new") {
    await until("in the background", () => away); await away;
    await b.getCrypto().forceDiscardSession(room); e1 = await send(b, room, "pushed"); r1 = await notify(sa, D, room, e1);
    await n.resume(); thaw();
  }
  await sleep(1500); // Long enough for its next poll to confirm the last.
  a.stopClient(); await n.close();
  let again = 0; const fresh = new Saved(); if (saved.has) fresh.acc = saved.acc, fresh.has = true;
  n = new Native(D); a = await start(sa, n, {}, { store: fresh, fetchFn: async (u, o) => {
    const r = await fetch(u, o); if (String(u).includes("/sync")) again += (await r.clone().json()).to_device?.events?.length ?? 0; return r;
  } });
  const got = [r1.body, e1 ? await read(a, room, e1, 4000).catch(() => null) : "pushed", await read(a, room, e2, 4000).catch(() => null)];
  a.stopClient(); b.stopClient(); await n.close(); return { got, dropped, taken, again };
}
let bad = 0; const res = await Promise.all([run("back", false), run("back", true), run("mid", false), run("mid", true), run("fail", false), run("fail", true), run("reply", false), run("reply", true), run("quiet", true), run("new", true, true), run("new", true)]);
for (const [i, what] of [[0, "coming back out of date"], [2, "losing the keys during a sync"], [4, "storing fails for another reason"], [6, "an answer the page can't read"]]) {
  const [off, on] = [res[i], res[i + 1]]; say("INFO", what, JSON.stringify({ off, on }));
  const ok1 = off.got[0] === "pushed" && off.got[2] === null && off.taken > 0 && off.again === 0, ok2 = on.got.join() === "pushed,pushed,not pushed" && on.dropped > 0; bad += !ok1 + !ok2;
  say(ok1 ? "PASS" : "FAIL", what + ": unguarded, a key is lost: the homeserver no longer has it"); say(ok2 ? "PASS" : "FAIL", what + ": guarded, nothing is lost");
}
const q = res[8], ok3 = q.got.join() === "true,while away,held,true,true,true,true" && !q.refused; bad += !ok3;
say(ok3 ? "PASS" : "FAIL", "away and back with no push between: the same client carries on", JSON.stringify(q));
{
  const [cut, whole] = [res[9], res[10]]; say("INFO", "sent to the background in a new sender's first sync", JSON.stringify({ cut, whole }));
  const ok4 = cut.got.join() === "pushed,pushed,", ok5 = whole.got.join() === "pushed,pushed,not pushed"; bad += !ok4 + !ok5;
  say(ok4 ? "PASS" : "FAIL", "a new sender's first key, cut off halfway: lost, whatever guards the sync position"); say(ok5 ? "PASS" : "FAIL", "a new sender's first key, the sync finished first: nothing is lost");
}
process.exit(bad ? 1 : 0);
