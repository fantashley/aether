import { describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import type { GeneratedSecretStorageKey } from "matrix-js-sdk/lib/crypto-api";
import { SetupError, setUpEncryption, setupStatus } from "./setup";
import { cryptoCallbacksFor } from "./verification";

const KEY = { privateKey: new Uint8Array(32).fill(7), encodedPrivateKey: "EsTc 1234", keyInfo: {} } as GeneratedSecretStorageKey;
const OTHER = { ...KEY, privateKey: new Uint8Array(32).fill(9) } as GeneratedSecretStorageKey;
const AES = "m.secret_storage.v1.aes-hmac-sha2";
const SECRETS = ["m.cross_signing.master", "m.cross_signing.self_signing", "m.cross_signing.user_signing"];
const notFound = () => Object.assign(new Error("404"), { httpStatus: 404, data: { errcode: "M_NOT_FOUND" } });

interface World {
  identity: boolean;
  privateLocal: boolean;
  /** Account data on the server. */
  data: Record<string, Record<string, unknown>>;
  /** Backup on the server: true, false, or the lookup fails. */
  backup: boolean | "fails";
  /** The cross-signing upload needs more auth (keys appeared meanwhile). */
  uploadRefused?: boolean;
  /** Storing a secret fails after this many succeed. */
  storeFailsAfter?: number;
  /** Something to do between steps (another device acting). */
  afterCrossSigning?: () => void;
  afterSecretStorage?: () => void;
}

function world(w: Partial<World> = {}): World {
  return { identity: false, privateLocal: false, data: {}, backup: false, ...w };
}

function fake(w: World) {
  const uploads: unknown[] = [];
  let signed = w.identity && w.privateLocal;
  const client = {} as MatrixClient;
  const callbacks = cryptoCallbacksFor(() => client);
  let stores = 0;
  const store = async (name: string) => {
    const keyId = w.data["m.secret_storage.default_key"]?.key as string;
    const got = await callbacks.getSecretStorageKey!({ keys: { [keyId]: {} as never } }, name);
    if (!got) throw new Error("no key to store secrets with");
    if (w.storeFailsAfter !== undefined && stores >= w.storeFailsAfter) throw new Error("network down");
    stores++;
    w.data[name] = { encrypted: { [got[0]]: { key: got[1][0] } } };
  };
  const crypto = {
    userHasCrossSigningKeys: vi.fn(async () => w.identity),
    getCrossSigningStatus: vi.fn(async () => ({
      privateKeysCachedLocally: { masterKey: w.privateLocal, selfSigningKey: w.privateLocal, userSigningKey: w.privateLocal },
    })),
    bootstrapCrossSigning: vi.fn(async ({ authUploadDeviceSigningKeys }) => {
      await authUploadDeviceSigningKeys(async (auth: unknown) => {
        uploads.push(auth);
        if (w.uploadRefused) throw Object.assign(new Error("401"), { httpStatus: 401, data: { flows: [] } });
      });
      w.identity = w.privateLocal = signed = true;
      w.afterCrossSigning?.();
    }),
    // Like the SDK: a new default key only if there's no AES one; then the missing secrets.
    bootstrapSecretStorage: vi.fn(async (opts: { createSecretStorageKey?: () => Promise<GeneratedSecretStorageKey> }) => {
      const def = w.data["m.secret_storage.default_key"]?.key as string | undefined;
      if (!def || w.data[`m.secret_storage.key.${def}`]?.algorithm !== AES) {
        if (!opts.createSecretStorageKey) throw new Error("unable to create a new secret storage key");
        const k = await opts.createSecretStorageKey();
        w.data["m.secret_storage.key.new"] = { algorithm: AES, iv: "i", mac: "m", check: k.privateKey[0] };
        w.data["m.secret_storage.default_key"] = { key: "new" };
        callbacks.cacheSecretStorageKey!("new", {} as never, k.privateKey);
      }
      for (const s of SECRETS) {
        const id = w.data["m.secret_storage.default_key"].key as string;
        if (!(w.data[s]?.encrypted as Record<string, unknown> | undefined)?.[id]) await store(s);
      }
      w.afterSecretStorage?.();
    }),
    resetKeyBackup: vi.fn(async () => {
      w.backup = true;
    }),
    getDeviceVerificationStatus: vi.fn(async () => ({ crossSigningVerified: signed })),
  };
  const authedRequest = vi.fn(async (_m: string, path: string) => {
    if (path === "/room_keys/version") {
      if (w.backup === "fails") throw Object.assign(new Error("502"), { httpStatus: 502 });
      if (!w.backup) throw notFound();
      return { version: "1" };
    }
    const type = decodeURIComponent(path.split("/account_data/")[1]);
    if (!(type in w.data)) throw notFound();
    return w.data[type];
  });
  Object.assign(client, {
    getCrypto: () => crypto,
    getUserId: () => "@me:hs",
    getDeviceId: () => "DEV",
    http: { authedRequest },
    // Like the SDK: a description without a mac accepts any key.
    secretStorage: {
      checkKey: async (key: Uint8Array, info: { check: number; mac?: string }) => !info.mac || key[0] === info.check,
    },
  });
  return { client, crypto, uploads, callbacks, authedRequest };
}

/** An account a setup made up to the default key, then stopped (after `stored` secrets). */
function interrupted(stored: number): World {
  const w = world({ identity: true, privateLocal: true });
  w.data["m.secret_storage.key.new"] = { algorithm: AES, iv: "i", mac: "m", check: KEY.privateKey[0] };
  w.data["m.secret_storage.default_key"] = { key: "new" };
  for (const s of SECRETS.slice(0, stored)) w.data[s] = { encrypted: { new: {} } };
  return w;
}

describe("where the account stands", () => {
  it("reads it all from the server", async () => {
    expect(await setupStatus(fake(world()).client)).toBe("fresh");
    expect(await setupStatus(fake(world({ identity: true, privateLocal: true })).client)).toBe("finish-new");
    expect(await setupStatus(fake(interrupted(1)).client)).toBe("finish-saved");
    expect(await setupStatus(fake(interrupted(3)).client)).toBe("none");
    expect(await setupStatus(fake(world({ identity: true })).client)).toBe("none");
  });

  it("won't offer setup when there's a recovery key but no identity", async () => {
    const w = world();
    w.data["m.secret_storage.default_key"] = { key: "old" };
    w.data["m.secret_storage.key.old"] = { algorithm: AES };
    expect(await setupStatus(fake(w).client)).toBe("none");
  });

  it("fails, rather than guess, when it can't read the account", async () => {
    const f = fake(world());
    f.authedRequest.mockRejectedValueOnce(Object.assign(new Error("502"), { httpStatus: 502 }));
    await expect(setupStatus(f.client)).rejects.toThrow("502");
  });
});

describe("setting up", () => {
  it("creates an identity and a recovery key, never asking the SDK to replace anything", async () => {
    const f = fake(world());
    expect(await setUpEncryption(f.client, KEY)).toBe("none");
    expect(f.uploads).toEqual([null]);
    expect(f.crypto.bootstrapCrossSigning.mock.calls[0][0]).not.toHaveProperty("setupNewCrossSigning");
    const opts = f.crypto.bootstrapSecretStorage.mock.calls[0][0];
    expect(opts).toMatchObject({ setupNewKeyBackup: false });
    expect(opts).not.toHaveProperty("setupNewSecretStorage");
  });

  it("never makes (so never deletes) a key backup, and says whether there is one", async () => {
    for (const [backup, outcome] of [
      [true, "existing"],
      [false, "none"],
      ["fails", "unknown"],
    ] as const) {
      const f = fake(world({ backup }));
      expect(await setUpEncryption(f.client, KEY)).toBe(outcome);
      expect(f.crypto.resetKeyBackup).not.toHaveBeenCalled();
    }
  });

  it("doesn't call it done when the default key changed underneath it", async () => {
    const w = world();
    // Another device moves the default to its own key, with every secret stored under it.
    w.afterSecretStorage = () => {
      w.data["m.secret_storage.default_key"] = { key: "theirs" };
      w.data["m.secret_storage.key.theirs"] = { algorithm: AES, iv: "i", mac: "m", check: 99 };
      for (const t of SECRETS) w.data[t] = { encrypted: { theirs: {} } };
    };
    await expect(setUpEncryption(fake(w).client, KEY)).rejects.toThrow(/didn't take/);
  });

  it("forgets the key afterwards, and never takes one outside setup", async () => {
    const f = fake(world());
    await setUpEncryption(f.client, KEY);
    const ask = () => f.callbacks.getSecretStorageKey!({ keys: { new: {} as never } }, "x");
    expect(await ask()).toBeNull();
    f.callbacks.cacheSecretStorageKey!("new", {} as never, KEY.privateKey);
    expect(await ask()).toBeNull();
  });

  it("finishes with a new key when an identity has none", async () => {
    const f = fake(world({ identity: true, privateLocal: true }));
    await setUpEncryption(f.client, KEY);
    expect(f.crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
    expect(await setupStatus(f.client)).toBe("none");
  });

  it("changes nothing for an account that's set up, or not safely settable", async () => {
    const withOldKey = world();
    withOldKey.data["m.secret_storage.default_key"] = { key: "old" };
    for (const w of [world({ identity: true }), interrupted(3), withOldKey]) {
      const f = fake(w);
      await expect(setUpEncryption(f.client, KEY)).rejects.toBeInstanceOf(SetupError);
      expect(f.crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
      expect(f.crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
    }
  });

  it("refuses, and doesn't retry, when the server wants more auth (keys appeared meanwhile)", async () => {
    const f = fake(world({ uploadRefused: true }));
    await expect(setUpEncryption(f.client, KEY)).rejects.toBeInstanceOf(SetupError);
    expect(f.uploads).toEqual([null]);
    expect(f.crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
  });

  it("stops if a recovery key appears while it creates the identity", async () => {
    const w = world();
    w.afterCrossSigning = () => {
      w.data["m.secret_storage.default_key"] = { key: "theirs" };
    };
    const f = fake(w);
    await expect(setUpEncryption(f.client, KEY)).rejects.toBeInstanceOf(SetupError);
    expect(f.crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
    expect(w.data["m.secret_storage.default_key"]).toEqual({ key: "theirs" });
  });
});

describe("an interrupted setup", () => {
  for (const after of [0, 1, 2]) {
    it(`resumes with the saved key after ${after} of 3 secrets, keeping the key`, async () => {
      const w = world();
      w.storeFailsAfter = after;
      const first = fake(w);
      await expect(setUpEncryption(first.client, KEY)).rejects.toThrow("network down");
      expect(await setupStatus(first.client)).toBe("finish-saved");

      w.storeFailsAfter = undefined;
      const again = fake(w);
      expect(await setUpEncryption(again.client, KEY)).toBe("none");
      expect(w.data["m.secret_storage.default_key"]).toEqual({ key: "new" });
      expect(again.crypto.bootstrapSecretStorage.mock.calls[0][0]).not.toHaveProperty("createSecretStorageKey");
      expect(await setupStatus(again.client)).toBe("none");
    });
  }

  for (const [what, change] of [
    ["no mac", (d: Record<string, unknown>) => delete d.mac],
    ["an empty mac", (d: Record<string, unknown>) => (d.mac = "")],
    ["an empty iv", (d: Record<string, unknown>) => (d.iv = "")],
  ] as const) {
    it(`won't resume when the key can't be checked (${what})`, async () => {
      const w = interrupted(1);
      change(w.data["m.secret_storage.key.new"]);
      const f = fake(w);
      expect(await setupStatus(f.client)).toBe("none");
      await expect(setUpEncryption(f.client, OTHER)).rejects.toBeInstanceOf(SetupError);
      expect(f.crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
    });
  }

  it("won't resume with a different key", async () => {
    const w = interrupted(1);
    const f = fake(w);
    await expect(setUpEncryption(f.client, OTHER)).rejects.toThrow(/isn't the recovery key/);
    expect(f.crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
  });
});
