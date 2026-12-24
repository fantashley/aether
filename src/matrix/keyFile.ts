// The keys to your encrypted messages, in a file: the format of the Matrix
// spec ("Key exports"), which Element and others write and read too. It's
// locked with a passphrase, using the browser's own cryptography.
import type { MatrixClient } from "matrix-js-sdk";
import { keyCounts } from "./keysAtRisk";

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
export const MAX_FILE_BYTES = 200 * 1024 * 1024;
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
  return { file: await lock(JSON.stringify(keys), passphrase), count: keys.length };
}

/**
 * Add the keys in a file to this device: messages waiting for one become
 * readable, and the keys go to your key backup, if it's on. Says how many
 * the file holds, and how many this device didn't have (null if it can't tell).
 */
export async function importKeys(client: MatrixClient, file: Blob, passphrase: string): Promise<{ count: number; added: number | null }> {
  const api = cryptoOf(client);
  if (file.size > MAX_FILE_BYTES) throw new KeyFileError(NOT_ONE);
  const text = await unlock(await file.text(), passphrase);
  let keys: unknown;
  try {
    keys = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!Array.isArray(keys)) throw new KeyFileError(DAMAGED);
  if (!keys.length) return { count: 0, added: 0 };
  const count = () => keyCounts(client).then((c) => c?.total ?? null, () => null);
  const before = await count();
  await api.importRoomKeysAsJson(text);
  const after = await count();
  // Others may have arrived meanwhile.
  return { count: keys.length, added: before === null || after === null ? null : Math.min(Math.max(after - before, 0), keys.length) };
}
