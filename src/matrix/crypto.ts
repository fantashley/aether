import { EventType, Method, type MatrixClient, type MatrixEvent } from "matrix-js-sdk";
import { removeAppKeys } from "./appKeys";
import { appKeysOn } from "./appKeysOn";
import { DecryptionFailureCode } from "matrix-js-sdk/lib/crypto-api";
import {
  APP_KEYS_MARK,
  markRetired,
  newCryptoKey,
  readSession,
  retiredSessionIds,
  saveSession,
  unmarkRetired,
  withSessionLock,
  type Session,
} from "./storage";

// End-to-end encryption: one device's crypto store, who may use it, and when
// it goes. The plan is in issue #9.
//
// Each sign-in is one Matrix device with its own Rust crypto store in
// IndexedDB, encrypted with a key kept in the session record. The store is
// not safe for two clients at once, so one tab at a time owns the device: it
// holds the device lock for as long as its client runs, and any other tab
// shows "Aether is open in another tab" until it is handed over.

/** The IndexedDB prefix of a session's crypto store. */
export function cryptoPrefix(sessionId: string): string {
  return `aether-crypto-${sessionId}`;
}

/** The databases the SDK keeps under a prefix (MatrixClient.clearStores deletes the same two). */
export function cryptoDatabases(sessionId: string): string[] {
  const prefix = cryptoPrefix(sessionId);
  return [`${prefix}::matrix-sdk-crypto`, `${prefix}::matrix-sdk-crypto-meta`];
}

/**
 * The name of a session's saved copy of its rooms (what the server last
 * synced), as given to the SDK's IndexedDBStore. Encrypted messages are in
 * it as they were sent, still encrypted; the rest is as readable as the
 * server has it. It goes with the crypto store when the session ends.
 */
export function syncStoreName(sessionId: string): string {
  return `aether-sync-${sessionId}`;
}

/** The database the SDK keeps under that name. */
export function syncDatabase(sessionId: string): string {
  return `matrix-js-sdk:${syncStoreName(sessionId)}`;
}

function fromBase64(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/**
 * The key of a session's crypto store. Sessions from before encryption have
 * none: one is made and saved under the session lock, so tabs starting
 * together agree on it. Null if the session is no longer the saved one.
 */
export async function cryptoKeyFor(session: Session): Promise<Uint8Array | null> {
  const saved = readSession();
  if (!saved || saved.id !== session.id) return null;
  if (saved.cryptoKey) return fromBase64(saved.cryptoKey);
  return withSessionLock(() => {
    const stored = readSession();
    if (!stored || stored.id !== session.id) return null;
    if (!stored.cryptoKey) {
      stored.cryptoKey = newCryptoKey();
      saveSession(stored);
    }
    return fromBase64(stored.cryptoKey);
  });
}

// ---------------------------------------------------------------------------
// Owning the device.

export interface DeviceLock {
  /** Let go of the device (after stopping the client that used it). Idempotent. */
  release(): void;
}

const lockName = (sessionId: string) => `aether.device.${sessionId}`;

/**
 * This tab's latest lock request per session, settled once that lock is let
 * go. A claim waits for it first, so a tab that restarts its client (React
 * remounting, "Try again") doesn't find its own, just-released lock taken.
 */
const ownClaims = new Map<string, Promise<unknown>>();

/** Whether this browser can coordinate tabs (without it, Aether runs without encryption). */
export function canOwnDevices(): boolean {
  return typeof navigator !== "undefined" && !!navigator.locks && typeof BroadcastChannel !== "undefined";
}

/**
 * Own the session's device. With `wait` false, resolves to null at once if
 * another tab owns it; with `wait` true, asks that tab to hand it over and
 * waits until it has. While owned, a request from another tab runs
 * `onHandOver` (which must stop the client and close its store) and then
 * lets go. `signal` abandons a wait.
 */
export async function claimDevice(
  sessionId: string,
  opts: { wait: boolean; onHandOver: () => void | Promise<void>; signal?: AbortSignal },
): Promise<DeviceLock | null> {
  // Registered before the first await, so a claim right after this one
  // (React remounting) waits for it, not for the one before.
  const previous = ownClaims.get(sessionId);
  let settle!: () => void;
  ownClaims.set(sessionId, new Promise<void>((r) => (settle = r)));
  try {
    await previous?.catch(() => {});
  } catch {
    // Never.
  }
  if (opts.signal?.aborted) {
    settle();
    throw new DOMException("Aborted", "AbortError");
  }
  const channel = new BroadcastChannel(lockName(sessionId));
  // Ask the owner to hand over, again now and then, in case it took the lock after the first ask.
  const asking = opts.wait ? setInterval(() => channel.postMessage("hand-over"), 2000) : undefined;
  if (opts.wait) channel.postMessage("hand-over");
  return new Promise<DeviceLock | null>((resolve, reject) => {
    void navigator.locks
      .request(
        lockName(sessionId),
        { mode: "exclusive", ifAvailable: !opts.wait, signal: opts.wait ? opts.signal : undefined },
        async (lock) => {
          clearInterval(asking);
          if (!lock) {
            channel.close();
            resolve(null);
            return;
          }
          let let_go!: () => void;
          const held = new Promise<void>((r) => (let_go = r));
          let released = false;
          const release = () => {
            if (released) return;
            released = true;
            channel.close();
            let_go();
          };
          channel.onmessage = async (e) => {
            if (e.data !== "hand-over" || released) return;
            try {
              await opts.onHandOver();
            } finally {
              release();
            }
          };
          resolve({ release });
          await held;
        },
      )
      .catch((err) => {
        clearInterval(asking);
        channel.close();
        reject(err);
      })
      .finally(settle);
  });
}

// Whether this browser has the session's store: told by listing IndexedDB
// where the browser can, else by a marker set once the store first opened.
const STORE_MARK = "aether.crypto.store.";
/** Set once the server says the session's device has keys that aren't here. */
const BLOCKED_MARK = "aether.crypto.blocked.";
/** Set when the saved rooms are to be fetched afresh (savedRooms.ts). */
export const REBUILD_MARK = "aether.rooms.rebuild.";
/** Whether it's known that the session's device has its encryption keys elsewhere. */
export const keysElsewhere = (sessionId: string) => localStorage.getItem(BLOCKED_MARK + sessionId) !== null;
const KEYS_ELSEWHERE =
  "This device's encryption keys aren't in this browser (it was signed in by another app, or its data was cleared). Sign out and in again to use encryption here.";

/**
 * Make sure that encryption running here can be noted, before it runs: once
 * it has, and its keys are published, a later start must be able to tell
 * (session.ts startCrypto). Throws if nothing can be written.
 */
export async function prepareStoreMark(sessionId: string) {
  // As long as the mark itself, so that one fits in its place.
  if (!(await encryptionHasRun(sessionId))) localStorage.setItem(STORE_MARK + sessionId, "0");
}

/** Note that encryption has run here. Throws if a later start couldn't tell. */
export async function markStoreOpened(sessionId: string) {
  if (localStorage.getItem(STORE_MARK + sessionId) === "1") return;
  try {
    localStorage.setItem(STORE_MARK + sessionId, "1");
  } catch (err) {
    if (!(await encryptionHasRun(sessionId))) throw err;
  }
}

/**
 * Whether encryption has ever run for this session here. Until it has, its
 * device has published no keys, so nobody can have sent it any. Told by the
 * mark; with none at all, by the databases: a start that only got as far as
 * making them leaves its "0" (prepareStoreMark), so these had it running
 * without being able to note it.
 */
export async function encryptionHasRun(sessionId: string): Promise<boolean> {
  const mark = localStorage.getItem(STORE_MARK + sessionId);
  return mark === null ? (await storeListed(sessionId)) === true : mark === "1";
}

/** Whether the session's databases are here, or null where the browser can't say. */
async function storeListed(sessionId: string): Promise<boolean | null> {
  if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return null;
  try {
    const names = new Set((await indexedDB.databases()).map((d) => d.name));
    return cryptoDatabases(sessionId).every((n) => names.has(n));
  } catch {
    return null;
  }
}

const hasLocalStore = async (sessionId: string) => (await storeListed(sessionId)) ?? localStorage.getItem(STORE_MARK + sessionId) === "1";

/**
 * Why crypto mustn't start for this device, or null if it may. With no
 * store for it here, the server must have no keys for the device either:
 * if it has, they belong to another app (a token sign-in reusing its
 * device) or to a store this browser lost, and starting would present new
 * keys for a device others know by its old ones.
 */
export async function deviceCryptoBlocked(client: MatrixClient, session: Session): Promise<string | null> {
  if (await hasLocalStore(session.id)) return null;
  // Once blocked, blocked for good (the keys never come here), so the next
  // start doesn't wait on the server to say so again.
  if (keysElsewhere(session.id)) return KEYS_ELSEWHERE;
  if (!(await deviceHasKeys(client, session.userId, session.deviceId!))) return null;
  localStorage.setItem(BLOCKED_MARK + session.id, "1");
  return KEYS_ELSEWHERE;
}

/** Whether the server has encryption keys for a device. */
export async function deviceHasKeys(client: MatrixClient, userId: string, deviceId: string): Promise<boolean> {
  const res = await client.http.authedRequest<{ device_keys?: Record<string, Record<string, unknown>> }>(
    Method.Post,
    "/keys/query",
    undefined,
    { device_keys: { [userId]: [deviceId] } },
  );
  return !!res.device_keys?.[userId]?.[deviceId];
}

// ---------------------------------------------------------------------------
// Deleting a retired device's store.

function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error ?? new Error(`couldn't delete ${name}`));
    // Blocked: a connection is still open. It completes once that closes;
    // until then the session stays on the retired list.
    const timer = setTimeout(() => reject(new Error(`deleting ${name} is blocked`)), 10_000);
    req.addEventListener("success", () => clearTimeout(timer));
    req.addEventListener("error", () => clearTimeout(timer));
  });
}

/**
 * Delete a signed-out session's crypto store, and its saved copy of its rooms. The caller owns its device
 * lock, and has stopped its client. The session is noted as retired first,
 * so a deletion that fails (or a closed tab) is retried at the next start.
 */
export async function deleteCryptoStore(sessionId: string): Promise<void> {
  markRetired(sessionId);
  // Also in a version that no longer puts keys there. And where it does, whatever the mark says: asking for nothing to be deleted does no harm.
  if (localStorage.getItem(APP_KEYS_MARK + sessionId) !== null || (sessionId.startsWith("trial-") && appKeysOn() && /^[\w-]+$/.test(sessionId))) await removeAppKeys(sessionId);
  await Promise.all([...cryptoDatabases(sessionId), syncDatabase(sessionId)].map(deleteDatabase));
  localStorage.removeItem(STORE_MARK + sessionId);
  localStorage.removeItem(BLOCKED_MARK + sessionId);
  localStorage.removeItem(REBUILD_MARK + sessionId);
  localStorage.removeItem(APP_KEYS_MARK + sessionId);
  await unmarkRetired(sessionId);
}

/**
 * Delete the stores of sessions retired earlier whose deletion didn't finish.
 * Each is skipped while a tab still owns its device (that tab deletes it).
 */
export async function purgeRetiredCryptoStores(): Promise<void> {
  if (!canOwnDevices() || typeof indexedDB === "undefined") return;
  const current = readSession()?.id;
  // An earlier version takes a session with its keys in the app's file for none, and forgets it without retiring it.
  const marked = Object.keys(localStorage).filter((k) => k.startsWith(APP_KEYS_MARK)).map((k) => k.slice(APP_KEYS_MARK.length));
  for (const id of new Set([...retiredSessionIds(), ...marked])) {
    if (id === current || id.startsWith("trial-")) continue; // Test build: src/trial.ts looks after its own.
    await navigator.locks
      .request(lockName(id), { mode: "exclusive", ifAvailable: true }, async (lock) => {
        if (lock) await deleteCryptoStore(id);
      })
      .catch(() => {
        // Left on the list for next time.
      });
  }
}

// ---------------------------------------------------------------------------
// Encryption state, as shown to the user.

/** Why encryption isn't running on this client, if it isn't. */
const unavailable = new WeakMap<MatrixClient, string>();

export function setEncryptionUnavailable(client: MatrixClient, reason: string) {
  unavailable.set(client, reason);
}

/** Null when the client can read and send encrypted messages; otherwise why not. */
export function encryptionUnavailable(client: MatrixClient): string | null {
  if (client.getCrypto()) return null;
  return unavailable.get(client) ?? "Encryption isn't running on this device.";
}

/** What to show in place of an encrypted message's body, or null once it has decrypted. */
export function undecryptedText(event: MatrixEvent, cryptoReady: boolean): string | null {
  if (event.isDecryptionFailure()) {
    switch (event.decryptionFailureReason) {
      case DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID:
      case DecryptionFailureCode.OLM_UNKNOWN_MESSAGE_INDEX:
        return "Waiting for the key to this message. It may arrive from another of your devices.";
      case DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP:
        return "Sent before this device signed in. You have no key backup to get its key from.";
      case DecryptionFailureCode.HISTORICAL_MESSAGE_BACKUP_UNCONFIGURED:
        return "Sent before this device signed in. Its key may be in your key backup, which this device can't open yet.";
      case DecryptionFailureCode.HISTORICAL_MESSAGE_WORKING_BACKUP:
        return "Sent before this device signed in. This device doesn't have its key yet.";
      case DecryptionFailureCode.HISTORICAL_MESSAGE_USER_NOT_JOINED:
        return "Sent before you joined, so you don't have its key.";
      case DecryptionFailureCode.MEGOLM_KEY_WITHHELD:
      case DecryptionFailureCode.MEGOLM_KEY_WITHHELD_FOR_UNVERIFIED_DEVICE:
        return "The sender's device didn't share the key to this message with this device.";
      default:
        return "This message couldn't be decrypted.";
    }
  }
  if (event.getType() !== EventType.RoomMessageEncrypted) return null;
  return cryptoReady ? "Decrypting…" : "Encrypted message. Encryption isn't running on this device.";
}
