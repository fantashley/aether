import { rmSync } from "node:fs";
import { Native, register, login, start, send, read, newRoom, until, sleep, sdk } from "./lib.mjs";
import { VerifierEvent, VerificationPhase, CryptoEvent } from "matrix-js-sdk/lib/crypto-api/index.js";
const tag = Date.now().toString(36), D = new URL(`../data/${tag}`, import.meta.url).pathname;
let ok = 0; const pass = (w, x = "") => { ok++; say("PASS", w, x); };
const must = (c, w, x) => { if (!c) throw new Error("FAIL " + w + " " + JSON.stringify(x)); pass(w); };
const secrets = {};
const cb = () => ({ getSecretStorageKey: async ({ keys }) => { const id = Object.keys(keys)[0]; return [id, secrets.key]; }, cacheSecretStorageKey: () => {} });
const sa = await register("alice" + tag), sb = await register("bob" + tag);
const n1 = new Native(D + "/a1");
let a = await start(sa, n1, cb()); const b = await start(sb, null);
const cr = a.getCrypto();
await cr.bootstrapCrossSigning({ authUploadDeviceSigningKeys: (mk) => mk({ type: "m.login.password", identifier: { type: "m.id.user", user: sa.userId }, password: "pw-alice" + tag }) });
const key = await cr.createRecoveryKeyFromPassphrase(); secrets.key = key.privateKey;
await cr.bootstrapSecretStorage({ createSecretStorageKey: async () => key, setupNewKeyBackup: true });
await cr.checkKeyBackupAndEnable();
must((await cr.getDeviceVerificationStatus(sa.userId, sa.deviceId)).crossSigningVerified, "cross-signing set up, this device verified");
const room = await newRoom(a, [b]);
const e1 = await send(a, room, "hello from the bridge"); must(await read(b, room, e1) === "hello from the bridge", "send: Bob reads a bridged message");
const e2 = await send(b, room, "hello back"); must(await read(a, room, e2) === "hello back", "receive: the bridged app reads Bob's");
const { Attachment } = await import("@matrix-org/matrix-sdk-crypto-wasm"); must(Attachment.encrypt(new Uint8Array(9)).encryptedData.length === 9, "attachments encrypt");
await until("backed up", async () => { const c = await cr.olmMachine.roomKeyCounts(); return c.total > 1 && c.total === c.backedUp; }); pass("key backup uploads every key");

// Verify a second bridged device by comparing emoji, as Aether does.
const s2 = await login("alice" + tag), n2 = new Native(D + "/a2"); const a2 = await start(s2, n2, cb());
must(!(await a2.getCrypto().getDeviceVerificationStatus(s2.userId, s2.deviceId)).crossSigningVerified, "a new device starts unverified");
const incoming = new Promise((r) => a.on(CryptoEvent.VerificationRequestReceived, r));
const r2 = await a2.getCrypto().requestOwnUserVerification(); const r1 = await incoming; await r1.accept();
await until("ready", () => r2.phase === VerificationPhase.Ready);
const v2 = await r2.startVerification("m.sas.v1"); await until("started", () => r1.verifier); const v1 = r1.verifier;
const emoji = []; for (const v of [v1, v2]) v.on(VerifierEvent.ShowSas, (s) => { emoji.push(s.sas.emoji.map((e) => e[0]).join("")); if (emoji.length === 2) { if (emoji[0] !== emoji[1]) throw new Error("emoji differ"); for (const x of shown) x.confirm(); s.confirm(); } else shown.push(s); }); const shown = [];
await Promise.all([v1.verify(), v2.verify()]);
must(emoji[0] === emoji[1], "verify: both devices show the same emoji");
await until("verified", async () => (await a2.getCrypto().getDeviceVerificationStatus(s2.userId, s2.deviceId)).crossSigningVerified); pass("verify: the new device comes out verified");
await until("backup key gossiped", () => a2.getCrypto().getSessionBackupPrivateKey()); pass("verify: it is given the backup key");
must(await read(a2, room, e2) === "hello back", "old messages come back from key backup");

// Reload: a new engine on the same file.
a.stopClient(); await sleep(100); await n1.close();
const n1b = new Native(D + "/a1"); a = await start(sa, n1b, cb());
must((await a.getCrypto().getDeviceVerificationStatus(sa.userId, sa.deviceId)).crossSigningVerified, "reload: still verified");
must(await read(a, room, e2) === "hello back", "reload: still reads old messages");
const e3 = await send(a, room, "after reload"); must(await read(b, room, e3) === "after reload", "reload: still sends");
const file = await a.getCrypto().exportRoomKeysAsJson(); must(JSON.parse(file).length > 1, "keys export to a file");
must(![n1, n2, n1b].some((n) => n.refused), "and no storage call failed in all of that");
say(`${ok} passed`); process.exit(0);
