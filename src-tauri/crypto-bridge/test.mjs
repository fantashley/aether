// Tests the built package itself: its engine, with its keys kept by another
// process (suite/examples/serve.rs), as the app keeps them.
//   node --test test.mjs     (after build.sh, and `cargo build -p suite --example serve`)
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

const here = import.meta.dirname;
const target = process.env.CARGO_TARGET_DIR ?? join(here, "target");
const tmp = mkdtempSync(join(tmpdir(), "crypto-bridge-"));
let m;
const running = new Set();

before(async () => {
  const [tarball, ...others] = readdirSync(join(here, "out"));
  assert.deepEqual(others, []);
  execFileSync("tar", ["-xzf", join(here, "out", tarball), "-C", tmp]);
  m = await import(pathToFileURL(join(tmp, "package/node.mjs")));
  await m.initAsync();
});
after(() => {
  for (const p of running) p.kill();
  rmSync(tmp, { recursive: true });
});

/** The process that has the key file. `alter` changes each request on its way. */
function native(name, alter = (req) => req) {
  const p = spawn(join(target, "debug/examples/serve"), [join(tmp, name)], { stdio: ["pipe", "pipe", "inherit"] });
  running.add(p);
  const waiting = [];
  let buf = Buffer.alloc(0);
  p.stdin.on("error", () => {});
  p.stdout.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
      const end = 4 + buf.readUInt32LE(0);
      waiting.shift().resolve(new Uint8Array(buf.subarray(4, end)));
      buf = buf.subarray(end);
    }
  });
  const gone = new Promise((r) => p.on("exit", r)).then(() => {
    running.delete(p);
    for (const w of waiting.splice(0)) w.reject(new Error("the app is gone"));
  });
  const n = {
    calls: 0,
    failures: 0,
    stop: () => (p.kill(), gone),
    call: (req) => {
      // Called with nothing: a storage call failed.
      if (!req) return void n.failures++;
      n.calls++;
      if (!running.has(p)) return Promise.reject(new Error("the app is gone"));
      const body = alter(req);
      const len = Buffer.alloc(4);
      len.writeUInt32LE(body.length);
      return new Promise((resolve, reject) => {
        waiting.push({ resolve, reject });
        p.stdin.write(Buffer.concat([len, body]));
      });
    },
  };
  return n;
}

const engine = (n) =>
  m.OlmMachine.initFromStore(new m.UserId("@a:example.org"), new m.DeviceId("DEVICE"), m.StoreHandle.openBridged(n.call));
const room = () => new m.RoomId("!r:example.org");

async function encrypt(e, body) {
  await e.shareRoomKey(room(), [], new m.EncryptionSettings());
  const content = JSON.parse(await e.encryptRoomEvent(room(), "m.room.message", JSON.stringify({ msgtype: "m.text", body })));
  return JSON.stringify({
    type: "m.room.encrypted",
    event_id: "$e:example.org",
    sender: "@a:example.org",
    origin_server_ts: 1,
    room_id: "!r:example.org",
    content,
  });
}
async function decrypt(e, event) {
  const settings = new m.DecryptionSettings(m.TrustRequirement.Untrusted);
  return JSON.parse((await e.decryptRoomEvent(event, room(), settings)).event).content.body;
}

test("is the version in source.json, under a name of its own", () => {
  const { upstream, revision } = JSON.parse(readFileSync(join(here, "source.json"), "utf8"));
  const p = JSON.parse(readFileSync(join(tmp, "package/package.json"), "utf8"));
  assert.equal(p.name, "@fantashley/matrix-sdk-crypto-wasm-bridged");
  assert.equal(p.version, `${upstream.version}-aether.${revision}`);
});

test("has the Matrix crates that the app's side is tested with", () => {
  // What's sent is their data. Everything else in it is plain JSON.
  const crate = /name = "((?:matrix-sdk|ruma|vodozemac)[^"]*)"\nversion = "([^"]+)"/g;
  const crates = (lock) => [...readFileSync(join(here, lock), "utf8").matchAll(crate)].map((m) => [m[1], m[2]]);
  const ours = new Map(crates("Cargo.lock"));
  const shared = crates("upstream/Cargo.lock").filter(([name]) => ours.has(name));
  assert.ok(shared.length >= 8, `${shared.length} shared`);
  for (const [name, version] of shared) assert.equal(ours.get(name), version, name);
});

test("keeps its keys in the app's file, across restarts of both", async () => {
  let n = native("kept");
  let e = await engine(n);
  const keys = e.identityKeys.ed25519.toBase64();
  const event = await encrypt(e, "hello");
  assert.equal(await decrypt(e, event), "hello");
  await n.stop();

  n = native("kept");
  e = await engine(n);
  assert.equal(e.identityKeys.ed25519.toBase64(), keys);
  assert.equal(await decrypt(e, event), "hello");
  assert.ok(n.calls > 0);
  assert.equal(n.failures, 0);
});

test("doesn't start with an app built from another source", async () => {
  const n = native("other", (req) => {
    const other = Uint8Array.from(req);
    other[0] ^= 1;
    return other;
  });
  await assert.rejects(engine(n), /different sources/);
  assert.ok(n.failures > 0);
});

test("says so when the app can't be reached", async () => {
  const n = native("gone");
  const e = await engine(n);
  assert.equal(n.failures, 0);
  await n.stop();
  await assert.rejects(encrypt(e, "lost"));
  assert.ok(n.failures > 0);
});

for (const [what, answer] of [
  ["throws", () => { throw new Error("no"); }],
  ["returns nothing", () => undefined],
  ["rejects", () => Promise.reject(new Error("no"))],
  ["answers with something else", async () => new ArrayBuffer(8)],
  ["answers with a buffer that's been handed on", async () => {
    const bytes = new Uint8Array(8);
    structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
    return bytes;
  }],
])
  test(`says so when the call ${what}`, async () => {
    let failures = 0;
    await assert.rejects(engine({ call: (req) => (req ? answer() : void failures++) }));
    assert.ok(failures > 0);
  });
