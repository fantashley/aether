import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventType, MatrixEvent, type MatrixClient } from "matrix-js-sdk";
import { DecryptionFailureCode } from "matrix-js-sdk/lib/crypto-api";
import {
  claimDevice,
  cryptoDatabases,
  syncDatabase,
  cryptoKeyFor,
  deleteCryptoStore,
  deviceCryptoBlocked,
  markStoreOpened,
  purgeRetiredCryptoStores,
  undecryptedText,
} from "./crypto";
import {
  STORAGE_KEY,
  clearSession,
  markRetired as retireCryptoStore,
  readSession,
  retiredSessionIds,
  saveSession,
  type Session,
} from "./storage";
import { installNamedLocks } from "../test/locks";

// Just enough IndexedDB for deleting and listing databases.
function installIndexedDB(existing: string[], opts: { failDelete?: boolean } = {}) {
  const dbs = new Set(existing);
  const deleted: string[] = [];
  const fake = {
    databases: async () => [...dbs].map((name) => ({ name, version: 1 })),
    deleteDatabase: (name: string) => {
      const req = new EventTarget() as EventTarget & { onsuccess?: () => void; onerror?: () => void; error?: Error };
      setTimeout(() => {
        if (opts.failDelete) {
          req.error = new Error("nope");
          req.onerror?.();
          req.dispatchEvent(new Event("error"));
        } else {
          dbs.delete(name);
          deleted.push(name);
          req.onsuccess?.();
          req.dispatchEvent(new Event("success"));
        }
      }, 0);
      return req;
    },
  };
  Object.defineProperty(globalThis, "indexedDB", { value: fake, configurable: true });
  return { dbs, deleted };
}

const base: Session = {
  id: "s1",
  baseUrl: "https://matrix.example.org",
  userId: "@me:example.org",
  accessToken: "at",
  deviceId: "DEV",
};

beforeEach(() => {
  localStorage.clear();
  installNamedLocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("session crypto key", () => {
  it("keeps a valid key in the saved session and drops a malformed one", () => {
    const key = btoa("k".repeat(32));
    saveSession({ ...base, cryptoKey: key });
    expect(readSession()?.cryptoKey).toBe(key);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...base, cryptoKey: btoa("short") }));
    expect(readSession()?.cryptoKey).toBeUndefined();
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...base, cryptoKey: "!!not base64" }));
    expect(readSession()?.cryptoKey).toBeUndefined();
  });

  it("gives a session from before encryption one key, saved once, that every start agrees on", async () => {
    saveSession(base);
    const [a, b] = await Promise.all([cryptoKeyFor(base), cryptoKeyFor(base)]);
    expect(a).toHaveLength(32);
    expect(b).toEqual(a);
    const saved = readSession()!;
    expect(saved.cryptoKey).toBeDefined();
    expect(await cryptoKeyFor(saved)).toEqual(a);
  });

  it("gives no key for a session that is no longer the saved one, even one that had a key", async () => {
    saveSession({ ...base, id: "other" });
    expect(await cryptoKeyFor(base)).toBeNull();
    expect(await cryptoKeyFor({ ...base, cryptoKey: btoa("k".repeat(32)) })).toBeNull();
    expect(readSession()?.cryptoKey).toBeUndefined();
  });
});

// Another tab: a fresh copy of the module, sharing only the locks and channels.
async function otherTab(): Promise<typeof import("./crypto")> {
  vi.resetModules();
  return import("./crypto");
}

describe("owning a device", () => {
  it("lets one tab own a device; another finds it taken", async () => {
    const first = await claimDevice("s1", { wait: false, onHandOver: () => {} });
    expect(first).not.toBeNull();
    const tab2 = await otherTab();
    expect(await tab2.claimDevice("s1", { wait: false, onHandOver: () => {} })).toBeNull();
    first!.release();
  });

  it("hands over when asked: the owner stops first, then the asker owns it", async () => {
    const order: string[] = [];
    const owner = await claimDevice("s1", {
      wait: false,
      onHandOver: async () => {
        await new Promise((r) => setTimeout(r, 20));
        order.push("owner stopped");
      },
    });
    expect(owner).not.toBeNull();
    const tab2 = await otherTab();
    const taker = await tab2.claimDevice("s1", { wait: true, onHandOver: () => {} });
    order.push("taker owns");
    expect(taker).not.toBeNull();
    expect(order).toEqual(["owner stopped", "taker owns"]);
    taker!.release();
  });

  it("re-claims at once after this tab lets go (a restarted client isn't locked out by itself)", async () => {
    const first = await claimDevice("s1", { wait: false, onHandOver: () => {} });
    first!.release();
    const again = await claimDevice("s1", { wait: false, onHandOver: () => {} });
    expect(again).not.toBeNull();
    again!.release();
  });

  it("abandons a wait when its signal aborts", async () => {
    const owner = await claimDevice("s1", { wait: false, onHandOver: () => new Promise(() => {}) });
    const abort = new AbortController();
    const tab2 = await otherTab();
    const waiting = tab2.claimDevice("s1", { wait: true, onHandOver: () => {}, signal: abort.signal });
    await new Promise((r) => setTimeout(r, 5));
    abort.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    owner!.release();
  });
});

describe("deleting a retired device's store", () => {
  it("deletes its databases, the saved rooms included, and forgets the session once done", async () => {
    const idb = installIndexedDB([...cryptoDatabases("s1"), syncDatabase("s1"), ...cryptoDatabases("s2"), syncDatabase("s2")]);
    await deleteCryptoStore("s1");
    expect(idb.deleted.sort()).toEqual([...cryptoDatabases("s1"), syncDatabase("s1")].sort());
    expect([...idb.dbs].sort()).toEqual([...cryptoDatabases("s2"), syncDatabase("s2")].sort());
    expect(retiredSessionIds()).toEqual([]);
  });

  it("keeps a session whose deletion failed on the list, and a later start finishes it", async () => {
    installIndexedDB(cryptoDatabases("s1"), { failDelete: true });
    await expect(deleteCryptoStore("s1")).rejects.toThrow();
    expect(retiredSessionIds()).toEqual(["s1"]);

    const idb = installIndexedDB(cryptoDatabases("s1"));
    await purgeRetiredCryptoStores();
    expect(idb.dbs.size).toBe(0);
    expect(retiredSessionIds()).toEqual([]);
  });

  it("at start, leaves the saved session's store and any store a tab still owns", async () => {
    const idb = installIndexedDB([...cryptoDatabases("s1"), ...cryptoDatabases("s2"), ...cryptoDatabases("s3")]);
    saveSession({ ...base, id: "s1" });
    localStorage.clear(); // only the markers below
    saveSession({ ...base, id: "s1" });
    retireCryptoStore("s1");
    retireCryptoStore("s2");
    retireCryptoStore("s3");
    const owner = await claimDevice("s2", { wait: false, onHandOver: () => {} });
    await purgeRetiredCryptoStores();
    expect([...idb.dbs].sort()).toEqual([...cryptoDatabases("s1"), ...cryptoDatabases("s2")].sort());
    expect(retiredSessionIds().sort()).toEqual(["s1", "s2"]);
    owner!.release();
  });
});

describe("retiring a device as its session goes", () => {
  it("marks a session retired before it is cleared, or replaced by another", () => {
    saveSession(base);
    saveSession({ ...base, id: "s2" });
    expect(retiredSessionIds()).toEqual(["s1"]);
    clearSession("s2");
    expect(retiredSessionIds().sort()).toEqual(["s1", "s2"]);
  });

  it("doesn't retire the saved session when another one's id is cleared, or when re-saved", () => {
    saveSession(base);
    saveSession({ ...base, accessToken: "refreshed" });
    clearSession("someone-else");
    expect(retiredSessionIds()).toEqual([]);
    expect(readSession()?.accessToken).toBe("refreshed");
  });
});

describe("a device whose keys aren't in this browser", () => {
  function clientWith(answer: unknown) {
    const authedRequest = vi.fn(async () => answer);
    return { client: { http: { authedRequest } } as unknown as MatrixClient, authedRequest };
  }
  const withKeys = { device_keys: { [base.userId]: { DEV: { keys: {} } } } };

  it("is refused when this browser has no store and the server has keys for the device", async () => {
    installIndexedDB([]);
    const { client, authedRequest } = clientWith(withKeys);
    expect(await deviceCryptoBlocked(client, base)).toMatch(/aren't in this browser/);
    expect(authedRequest).toHaveBeenCalledWith("POST", "/keys/query", undefined, {
      device_keys: { [base.userId]: ["DEV"] },
    });
  });

  it("is fine for a new device, and for a store this browser has", async () => {
    installIndexedDB([]);
    expect(await deviceCryptoBlocked(clientWith({ device_keys: { [base.userId]: {} } }).client, base)).toBeNull();

    installIndexedDB(cryptoDatabases(base.id));
    const { client, authedRequest } = clientWith(withKeys);
    expect(await deviceCryptoBlocked(client, base)).toBeNull();
    expect(authedRequest).not.toHaveBeenCalled();
  });

  it("counts half a store as none", async () => {
    installIndexedDB([cryptoDatabases(base.id)[1]]);
    expect(await deviceCryptoBlocked(clientWith(withKeys).client, base)).not.toBeNull();
  });

  it("asks the server when the browser can't list databases, unless the store was opened here before", async () => {
    Object.defineProperty(globalThis, "indexedDB", { value: {}, configurable: true });
    expect(await deviceCryptoBlocked(clientWith(withKeys).client, base)).not.toBeNull();
    await markStoreOpened(base.id);
    const { client, authedRequest } = clientWith(withKeys);
    expect(await deviceCryptoBlocked(client, base)).toBeNull();
    expect(authedRequest).not.toHaveBeenCalled();
  });
});

describe("undecrypted messages", () => {
  const encrypted = () =>
    new MatrixEvent({ type: EventType.RoomMessageEncrypted, content: { algorithm: "m.megolm.v1.aes-sha2" } });
  const failed = (code: DecryptionFailureCode) => {
    const ev = encrypted();
    vi.spyOn(ev, "isDecryptionFailure").mockReturnValue(true);
    vi.spyOn(ev, "decryptionFailureReason", "get").mockReturnValue(code);
    return ev;
  };

  it("says why a message can't be read", () => {
    expect(undecryptedText(failed(DecryptionFailureCode.MEGOLM_UNKNOWN_INBOUND_SESSION_ID), true)).toMatch(/Waiting/);
    expect(undecryptedText(failed(DecryptionFailureCode.HISTORICAL_MESSAGE_NO_KEY_BACKUP), true)).toMatch(
      /no key backup/,
    );
    // A backup this device can't open yet, or hasn't checked, may still have the key.
    expect(undecryptedText(failed(DecryptionFailureCode.HISTORICAL_MESSAGE_BACKUP_UNCONFIGURED), true)).toMatch(
      /may be in your key backup/,
    );
    expect(undecryptedText(failed(DecryptionFailureCode.HISTORICAL_MESSAGE_WORKING_BACKUP), true)).not.toMatch(
      /isn't in|no key backup/,
    );
    expect(undecryptedText(failed(DecryptionFailureCode.MEGOLM_KEY_WITHHELD), true)).toMatch(/didn't share/);
    expect(undecryptedText(failed(DecryptionFailureCode.UNKNOWN_ERROR), true)).toMatch(/couldn't be decrypted/);
  });

  it("tells a message still decrypting from one this device can't decrypt at all", () => {
    expect(undecryptedText(encrypted(), true)).toBe("Decrypting…");
    expect(undecryptedText(encrypted(), false)).toMatch(/Encryption isn't running/);
  });

  it("shows nothing for a message that has decrypted, or was never encrypted", () => {
    const plain = new MatrixEvent({ type: EventType.RoomMessage, content: { msgtype: "m.text", body: "hi" } });
    expect(undecryptedText(plain, true)).toBeNull();
  });
});

describe("clearing credentials when storage is full", () => {
  function fullFor(pred: (key: string) => boolean) {
    const real = Storage.prototype.setItem;
    return vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, k: string, v: string) {
      if (pred(k)) throw new DOMException("full", "QuotaExceededError");
      return real.call(this, k, v);
    });
  }

  it("leaves an id-only record where the session was when no marker fits, and the next start finishes", async () => {
    saveSession({ ...base, cryptoKey: btoa("k".repeat(32)) });
    fullFor((k) => k.startsWith("aether.crypto.retired."));
    clearSession(base.id);
    vi.restoreAllMocks();
    const raw = localStorage.getItem(STORAGE_KEY)!;
    expect(raw).not.toContain("at");
    expect(raw).not.toContain("cryptoKey");
    expect(readSession()).toBeNull();
    expect(retiredSessionIds()).toEqual([base.id]);
    // A start doesn't throw it away as an unreadable record.
    const { loadSession } = await import("./storage");
    expect(loadSession()).toBeNull();
    expect(retiredSessionIds()).toEqual([base.id]);

    const idb = installIndexedDB(cryptoDatabases(base.id));
    await purgeRetiredCryptoStores();
    expect(idb.dbs.size).toBe(0);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("removes the credentials anyway when nothing fits at all", () => {
    saveSession(base);
    fullFor(() => true);
    expect(() => clearSession(base.id)).not.toThrow();
    vi.restoreAllMocks();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("keeps an id-only record's device retired when a new session is saved over it", () => {
    saveSession(base);
    fullFor((k) => k.startsWith("aether.crypto.retired."));
    clearSession(base.id);
    vi.restoreAllMocks();
    saveSession({ ...base, id: "s2" });
    expect(retiredSessionIds()).toEqual([base.id]);
    expect(readSession()?.id).toBe("s2");
  });
});

describe("finishing a retired device beside a new sign-in", () => {
  it("removes the id-only record only under the session lock, never a sign-in saved meanwhile", async () => {
    const { withSessionLock } = await import("./storage");
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ retired: "s1" }));
    installIndexedDB(cryptoDatabases("s1"));

    // Another tab is signing in: it holds the session lock.
    let signIn!: () => void;
    const held = withSessionLock(() => new Promise<void>((r) => (signIn = r)));
    await new Promise((r) => setTimeout(r, 5));

    const deleting = deleteCryptoStore("s1");
    await new Promise((r) => setTimeout(r, 20));
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({ retired: "s1" }); // waiting for the lock

    saveSession({ ...base, id: "s2" });
    signIn();
    await held;
    await deleting;
    expect(readSession()?.id).toBe("s2");
  });
});
