// The turn-taking loop alone, with a control. MODE: ext | noext | gap
import { Native, register, start, send, read, newRoom, until, sleep, notify } from "./lib.mjs";
const MODE = process.env.MODE, N = +(process.env.N ?? 10), W = process.env.W ?? "0";
const tag = Date.now().toString(36) + MODE + W, D = new URL(`../data/${tag}`, import.meta.url).pathname + "/a";
const sa = await register("alice" + tag), sb = await register("bob" + tag);
let n = new Native(D), a = await start(sa, n); const b = await start(sb, null);
const room = await newRoom(a, [b]); await read(a, room, await send(b, room, "w")); await read(b, room, await send(a, room, "w2"));
let last, fails = [];
const T = []; const f0 = globalThis.fetch; globalThis.fetch = async (u, o) => {
  const who = String(new Headers(o?.headers).get("authorization")).includes(sa.accessToken) ? "A" : "B", url = String(u);
  const r = await f0(u, o);
  if (url.includes("sendToDevice")) { const m = JSON.parse(o.body).messages; T.push(`${who} sends ${url.match(/sendToDevice\/([^/]+)/)[1]} -> ${Object.entries(m).map(([u, d]) => u[1] + ":" + Object.values(d).map((c) => c.ciphertext ? "olm" + Object.values(c.ciphertext)[0].type : c.code ?? "?")).join(" ")} ${r.status}`); }
  if (url.includes("keys/claim")) T.push(who + " claims a key");
  if (url.includes("/sync")) { const j = await r.clone().json().catch(() => ({})); for (const e of j.to_device?.events ?? []) T.push(`${who} gets ${e.type} from ${e.sender[1]} olm${Object.values(e.content.ciphertext ?? {})[0]?.type}`); }
  return r; };
for (let i = 0; i < N; i++) { T.push("--- round " + i);
  a.stopClient(); await sleep(100); await n.close();
  await b.getCrypto().forceDiscardSession(room); const x = await send(b, room, "x" + i);
  const r = MODE === "ext" ? await notify(sa, D, room, x) : { body: "x" + i };
  n = new Native(D); a = await start(sa, n);
  if (MODE === "gap") await sleep(600);
  await b.getCrypto().forceDiscardSession(room);
  const y = await send(b, room, "y" + i), z = await send(a, room, "z" + i);
  const g = [r.body ?? JSON.stringify(r), await read(a, room, x, 5000).catch(() => "XX"), await read(a, room, y, 5000).catch(() => "XX"), await read(b, room, z, 5000).catch(() => "XX")];
  const sid = b.getRoom(room).findEventById(z)?.getWireContent().session_id?.slice(0, 6);
  if (g.join() !== ["x", "x", "y", "z"].map((k) => k + i).join()) fails.push({ i, g: g.join(), newSession: sid !== last, sid, bob: b.getRoom(room).findEventById(z)?.decryptionFailureReason });
  last = sid;
}
say(MODE, W, `${N - fails.length}/${N} rounds fine`, JSON.stringify(fails)); if (fails.length) { const k = T.indexOf("--- round " + Math.max(0, fails[0].i - 2)); say(T.slice(k).join("\n")); } process.exit(fails.length ? 1 : 0);
