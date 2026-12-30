// Aether comes back after the extension used the keys, with a sync response
// already on its way, and saves its sync position as Aether does.
// guard: ask whether the keys are still ours before the SDK sees a response.
import { Native, register, start, send, read, newRoom, until, sleep, notify, sdk } from "./lib.mjs";
import { SyncAccumulator } from "matrix-js-sdk/lib/sync-accumulator.js";
process.on("unhandledRejection", (e) => { if (!/NOT OWNER|STALE/.test(String(e))) { say("FAIL", e); process.exit(1); } });
class Saved extends sdk.MemoryStore {
  acc = new SyncAccumulator(); has = false;
  setSyncData(d) { this.acc.accumulate(structuredClone(d)); this.has = true; return Promise.resolve(); }
  getSavedSync() { return Promise.resolve(this.has ? structuredClone(this.acc.getJSON(true)) : null); }
  getSavedSyncToken() { return Promise.resolve(this.has ? this.acc.getNextBatchToken() : null); }
}
async function run(guard) {
  const tag = Date.now().toString(36) + (guard ? "g" : "n"), D = new URL(`../data/${tag}`, import.meta.url).pathname + "/a";
  const sa = await register("alice" + tag), sb = await register("bob" + tag), saved = new Saved();
  let n = new Native(D), frozen = null, thaw, dropped = 0, taken = 0;
  const fetchFn = async (u, o) => {
    const r = await fetch(u, o); if (!String(u).includes("/sync")) return r;
    if (frozen) { await frozen; if (guard && (await n.resume()).includes("STALE")) { dropped++; return new Promise(() => {}); } taken++; }
    return r;
  };
  let a = await start(sa, n, {}, { store: saved, fetchFn }); const b = await start(sb, null);
  const room = await newRoom(a, [b]); await read(a, room, await send(b, room, "before"));
  // iOS freezes Aether mid-poll. A push runs the extension; a later message has none.
  frozen = new Promise((r) => (thaw = r)); await n.suspend();
  await b.getCrypto().forceDiscardSession(room); const e1 = await send(b, room, "pushed"); const r1 = await notify(sa, D, room, e1);
  await b.getCrypto().forceDiscardSession(room); const e2 = await send(b, room, "not pushed");
  await n.resume(); thaw(); await sleep(1500); // Long enough for its next poll to confirm the last.
  a.stopClient(); await n.close();
  const fresh = new Saved(); if (saved.has) fresh.acc = saved.acc, fresh.has = true;
  n = new Native(D); a = await start(sa, n, {}, { store: fresh });
  const got = [r1.body, await read(a, room, e1, 4000).catch(() => null), await read(a, room, e2, 4000).catch(() => null)];
  a.stopClient(); b.stopClient(); await n.close(); return { got, dropped, taken };
}
const [off, on] = await Promise.all([run(false), run(true)]);
say("INFO without the check:", JSON.stringify(off)); say("INFO with it:", JSON.stringify(on));
const ok1 = off.got[0] === "pushed" && off.got[2] === null && off.taken > 0, ok2 = on.got.join() === "pushed,pushed,not pushed" && on.dropped > 0;
say(ok1 ? "PASS" : "FAIL", "accepting a sync while out of date loses a key for good (the hazard is real)");
say(ok2 ? "PASS" : "FAIL", "asking who owns the keys before accepting it loses nothing");
process.exit(ok1 && ok2 ? 0 : 1);
