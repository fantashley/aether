// The keys to your encrypted messages, in a file: the format of the Matrix
// spec ("Key exports"), which Element and others write and read too. It's
// locked with a passphrase, using the browser's own cryptography.
import type { MatrixClient } from "matrix-js-sdk";
import { KeysClosed } from "./keyWrites";

const BEGIN = "-----BEGIN MEGOLM SESSION DATA-----";
const END = "-----END MEGOLM SESSION DATA-----";
const VERSION = 1;
const SALT = 16;
const IV = 16;
const MAC = 32;
/** Before the locked keys: the version, salt, IV and number of rounds. */
const HEAD = 1 + SALT + IV + 4;
/** How much work each guess at the passphrase takes: as many rounds as Element uses. */
const ROUNDS = 500_000;
/** A file may ask for other numbers of rounds, but not so many that it would never open. */
const MAX_ROUNDS = 10_000_000;
/** About as much text as browsers can hold in one piece. */
export const MAX_FILE_BYTES = 500 * 1024 * 1024;
/** Bytes to a line of the file. */
const LINE = 72;

/** Something to tell the person as it is. */
export class KeyFileError extends Error {}

type Bytes = Uint8Array<ArrayBuffer>;

async function deriveKeys(passphrase: string, salt: Bytes, rounds: number): Promise<{ aes: CryptoKey; mac: CryptoKey }> {
  const typed = await crypto.subtle.importKey("raw", new TextEncoder().encode(passphrase), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-512", salt, iterations: rounds }, typed, 512);
  const [aes, mac] = await Promise.all([
    crypto.subtle.importKey("raw", bits.slice(0, 32), "AES-CTR", false, ["encrypt", "decrypt"]),
    crypto.subtle.importKey("raw", bits.slice(32), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]),
  ]);
  return { aes, mac };
}

const counter = (iv: Bytes) => ({ name: "AES-CTR", counter: iv, length: 64 });

/** `text`, locked with the passphrase, as the contents of a key file. */
export async function lock(text: string, passphrase: string, rounds = ROUNDS): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SALT));
  const iv = crypto.getRandomValues(new Uint8Array(IV));
  iv[8] &= 0x7f; // As the spec asks: implementations differ in how the counter overflows, so it never may.
  const { aes, mac } = await deriveKeys(passphrase, salt, rounds);
  const locked = new Uint8Array(await crypto.subtle.encrypt(counter(iv), aes, new TextEncoder().encode(text)));
  const all = new Uint8Array(HEAD + locked.length + MAC);
  all[0] = VERSION;
  all.set(salt, 1);
  all.set(iv, 1 + SALT);
  new DataView(all.buffer).setUint32(1 + SALT + IV, rounds);
  all.set(locked, HEAD);
  all.set(new Uint8Array(await crypto.subtle.sign("HMAC", mac, all.subarray(0, -MAC))), HEAD + locked.length);
  const lines = [BEGIN];
  for (let i = 0; i < all.length; i += LINE) lines.push(btoa(String.fromCharCode(...all.subarray(i, i + LINE))));
  return [...lines, END, ""].join("\n");
}

const NOT_ONE = "That isn't a file of encryption keys.";
const DAMAGED = "This file of encryption keys is damaged or incomplete.";

/** What a key file holds; throws a KeyFileError if it isn't one, or the passphrase isn't its own. */
export async function unlock(file: string, passphrase: string): Promise<string> {
  const start = file.indexOf(BEGIN);
  if (start < 0) throw new KeyFileError(NOT_ONE);
  const end = file.indexOf(END, start);
  if (end < 0) throw new KeyFileError(DAMAGED);
  let all: Bytes;
  try {
    const raw = atob(file.slice(start + BEGIN.length, end).replace(/\s+/g, ""));
    all = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) all[i] = raw.charCodeAt(i);
  } catch {
    throw new KeyFileError(DAMAGED);
  }
  if (all.length && all[0] !== VERSION) throw new KeyFileError("This file of encryption keys is of a kind Aether can't read.");
  if (all.length < HEAD + MAC) throw new KeyFileError(DAMAGED);
  const rounds = new DataView(all.buffer).getUint32(1 + SALT + IV);
  if (rounds < 1 || rounds > MAX_ROUNDS) throw new KeyFileError(DAMAGED);
  const { aes, mac } = await deriveKeys(passphrase, all.slice(1, 1 + SALT), rounds);
  // Before anything else is made of it: nobody changed it, and this is its passphrase.
  if (!(await crypto.subtle.verify("HMAC", mac, all.subarray(-MAC), all.subarray(0, -MAC)))) throw new KeyFileError("That's not the passphrase of this file, or the file is damaged.");
  const text = await crypto.subtle.decrypt(counter(all.slice(1 + SALT, 1 + SALT + IV)), aes, all.subarray(HEAD, -MAC));
  return new TextDecoder().decode(text);
}

function cryptoOf(client: MatrixClient) {
  const api = client.getCrypto();
  if (!api) throw new KeyFileError("Encryption isn't working on this device, so its keys can't be reached.");
  return api;
}

/** Every message key this device holds, as a file locked with the passphrase, and how many there are. */
export async function exportKeys(client: MatrixClient, passphrase: string): Promise<{ file: string; count: number }> {
  const keys = await cryptoOf(client).exportRoomKeys();
  if (!keys.length) throw new KeyFileError("This device has no encryption keys to export yet.");
  const file = await lock(JSON.stringify(keys), passphrase);
  if (file.length > MAX_FILE_BYTES) throw new KeyFileError("This device has too many encryption keys to fit in one file.");
  return { file, count: keys.length };
}

const MEGOLM = "m.megolm.v1.aes-sha2";

/** A key as files have it, and what's in it: where in its session it starts (it opens that message and all later ones). */
interface Key {
  entry: object;
  /** Its room and session. */
  id: string;
  start: number;
  raw: string;
  /** Whose it's said to be: the library takes no copy of a key that says otherwise. */
  sender: string;
}

/**
 * Read a key, or null if it isn't one, or isn't of the session it says: the
 * library would store it as that session's, and then refuse the real key.
 * (The format is Olm's "session export": version, index, ratchet, public key.)
 */
function readKey(entry: unknown): Key | null {
  const k = entry as Partial<Record<"algorithm" | "room_id" | "session_id" | "session_key" | "sender_key" | "sender_claimed_keys", unknown>> | null;
  if (k?.algorithm !== MEGOLM || typeof k.room_id !== "string" || typeof k.session_id !== "string" || typeof k.session_key !== "string") return null;
  let raw: string;
  try {
    raw = atob(k.session_key);
  } catch {
    return null;
  }
  if (raw.length !== 165 || raw.charCodeAt(0) !== 1) return null;
  if (btoa(raw.slice(133)).replace(/=+$/, "") !== k.session_id) return null;
  const start = [1, 2, 3, 4].reduce((n, i) => n * 256 + raw.charCodeAt(i), 0);
  // As the library has it: the claimed keys may be left out, but not be anything else.
  const { sender_key: from, sender_claimed_keys: claims = {} } = k;
  if (typeof from !== "string" || typeof claims !== "object" || !claims) return null;
  const claimed = Object.entries(claims);
  if (!claimed.every(([, v]) => typeof v === "string")) return null;
  const said = [from, ...claimed.map(([name, v]) => `${name}:${v as string}`).sort()];
  const sender = JSON.stringify(said.map((v) => v.replace(/=+$/, "")));
  return { entry: k, id: JSON.stringify([k.room_id, k.session_id]), start, raw, sender };
}

/** A key as it is from a later message on: Megolm's ratchet, four parts that each step 256 times as often as the one before. */
async function advance(raw: string, from: number, to: number): Promise<string> {
  const all = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  const part = (i: number) => all.subarray(5 + i * 32, 37 + i * 32);
  const hash = async (i: number, into: number) => {
    const key = await crypto.subtle.importKey("raw", part(i), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    part(into).set(new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array([into]))));
  };
  let at = from;
  for (let i = 0; i < 4; i++) {
    const every = 256 ** (3 - i);
    const steps = Math.floor(to / every) - Math.floor(at / every);
    if (!steps) continue;
    for (let n = 1; n < steps; n++) await hash(i, i);
    // The last step starts the parts after it anew, and itself last.
    for (let into = 3; into >= i; into--) await hash(i, into);
    at = Math.floor(to / every) * every;
  }
  new DataView(all.buffer).setUint32(1, to);
  return String.fromCharCode(...all);
}

/** Whether `mine` opens all that `theirs` does: the same key, from the same message or an earlier one. */
async function covers(mine: Key, theirs: Key): Promise<boolean> {
  if (mine.sender !== theirs.sender || mine.start > theirs.start) return false;
  return (mine.start === theirs.start ? mine.raw : await advance(mine.raw, mine.start, theirs.start)) === theirs.raw;
}

/** Keys go in this many at a time, so sync, and stopping, needn't wait long. */
const BATCH = 200;

/** What came of an import: `count` keys in the file, of which `added` were new here (or start earlier than this device's) and `skipped` couldn't be used. */
export interface Imported {
  count: number;
  added: number;
  skipped: number;
}

/**
 * Add the keys in a file to this device: messages waiting for one become
 * readable, and the keys go to your key backup, if it's on.
 */
export async function importKeys(client: MatrixClient, file: Blob, passphrase: string): Promise<Imported> {
  const api = cryptoOf(client);
  if (file.size > MAX_FILE_BYTES) throw new KeyFileError("This file is too big for Aether to read.");
  const text = await unlock(await file.text(), passphrase);
  let entries: unknown;
  try {
    entries = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!Array.isArray(entries)) throw new KeyFileError(DAMAGED);

  // Each session's keys, the earliest first.
  const sessions = new Map<string, Key[]>();
  let unusable = 0;
  for (const entry of entries) {
    const key = readKey(entry);
    if (!key) {
      unusable++;
      continue;
    }
    // Every copy, even of the same key: the library may refuse one for what else it says, and take the next.
    const copies = sessions.get(key.id);
    if (copies) copies.push(key);
    else sessions.set(key.id, [key]);
  }
  if (!sessions.size) return { count: unusable, added: 0, skipped: unusable };
  for (const keys of sessions.values()) keys.sort((a, b) => a.start - b.start);

  const held = async () => new Map((await api.exportRoomKeys()).flatMap((k) => readKey(k) ?? []).map((k) => [k.id, k]));
  const before = await held();
  const put = (keys: Key[]) => api.importRoomKeysAsJson(JSON.stringify(keys.map((k) => k.entry)));
  // The library keeps the better of what it has and what comes, but of two
  // that come together, the last: so never one session twice in a batch.
  for (let nth = 0, left = [...sessions.values()]; left.length; nth++, left = left.filter((keys) => keys.length > nth)) {
    for (let i = 0; i < left.length; i += BATCH) {
      const batch = left.slice(i, i + BATCH).map((keys) => keys[nth]);
      try {
        await put(batch);
      } catch (err) {
        if (err instanceof KeysClosed) throw err;
        // One it can't read keeps out the rest: one by one, then.
        for (const key of batch) {
          await put([key]).catch((e: unknown) => {
            if (e instanceof KeysClosed) throw e;
          });
        }
      }
    }
  }

  // It doesn't say which it left out, so look.
  const after = await held();
  let added = 0;
  let had = 0;
  let skipped = unusable;
  for (const [id, copies] of sessions) {
    const was = before.get(id);
    const is = after.get(id);
    let covered = 0;
    for (const key of copies) if (is && (await covers(is, key))) covered++;
    skipped += copies.length - covered;
    // Copies of one key count once.
    if (!covered) continue;
    if (was && was.start <= is!.start) had++;
    else added++;
  }
  return { count: added + had + skipped, added, skipped };
}
