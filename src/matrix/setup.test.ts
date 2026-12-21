import { describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import type { GeneratedSecretStorageKey } from "matrix-js-sdk/lib/crypto-api";
import { SetupError, setUpEncryption, setupStatus } from "./setup";
import { cryptoCallbacksFor } from "./verification";

const KEY = { privateKey: new Uint8Array(32).fill(7), encodedPrivateKey: "EsTc 1234", keyInfo: {} } as GeneratedSecretStorageKey;

interface World {
  /** Cross-signing keys on the server (as the SDK will see them after a query). */
  serverKeys: boolean;
  privateLocal: boolean;
  defaultKey: string | null;
  backup: boolean;
  /** The upload is refused as needing more auth (keys appeared meanwhile). */
  uploadRefused?: boolean;
}

function fake(w: World) {
  let signed = false;
  const uploads: unknown[] = [];
  let stored: [string, Uint8Array] | null = null;
  const client = {} as MatrixClient;
  const callbacks = cryptoCallbacksFor(() => client);
  const crypto = {
    userHasCrossSigningKeys: vi.fn(async () => w.serverKeys),
    getCrossSigningStatus: vi.fn(async () => ({
      privateKeysCachedLocally: { masterKey: w.privateLocal, selfSigningKey: w.privateLocal, userSigningKey: w.privateLocal },
    })),
    bootstrapCrossSigning: vi.fn(async ({ authUploadDeviceSigningKeys }) => {
      await authUploadDeviceSigningKeys(async (auth: unknown) => {
        uploads.push(auth);
        if (w.uploadRefused) throw Object.assign(new Error("401"), { httpStatus: 401, data: { flows: [] } });
      });
      w.serverKeys = true;
      w.privateLocal = true;
      signed = true;
    }),
    getKeyBackupInfo: vi.fn(async () => (w.backup ? { version: "1" } : null)),
    bootstrapSecretStorage: vi.fn(async ({ createSecretStorageKey }) => {
      const k = await createSecretStorageKey();
      // Like the SDK: cache the new key, then store secrets, asking for it back.
      callbacks.cacheSecretStorageKey!("new-key", {} as never, k.privateKey);
      const got = await callbacks.getSecretStorageKey!({ keys: { "new-key": {} as never } }, "m.cross_signing.master");
      if (!got) throw new Error("no key to store secrets with");
      stored = got;
      w.defaultKey = "new-key";
    }),
    getDeviceVerificationStatus: vi.fn(async () => ({ crossSigningVerified: signed || (w.serverKeys && w.privateLocal) })),
    isSecretStorageReady: vi.fn(async () => w.defaultKey !== null),
  };
  Object.assign(client, {
    getCrypto: () => crypto,
    getUserId: () => "@me:hs",
    getDeviceId: () => "DEV",
    secretStorage: { getDefaultKeyId: async () => w.defaultKey },
  });
  return { client, crypto, uploads, callbacks, stored: () => stored };
}

describe("where the account stands", () => {
  it("is fresh with no identity, finish with local keys and no recovery key, else nothing", async () => {
    expect(await setupStatus(fake({ serverKeys: false, privateLocal: false, defaultKey: null, backup: false }).client)).toBe("fresh");
    expect(await setupStatus(fake({ serverKeys: true, privateLocal: true, defaultKey: null, backup: false }).client)).toBe("finish");
    expect(await setupStatus(fake({ serverKeys: true, privateLocal: false, defaultKey: null, backup: false }).client)).toBe("none");
    expect(await setupStatus(fake({ serverKeys: true, privateLocal: true, defaultKey: "k", backup: false }).client)).toBe("none");
  });

  it("asks the server, not the SDK's cache, whether keys exist", async () => {
    const { client, crypto } = fake({ serverKeys: false, privateLocal: false, defaultKey: null, backup: false });
    await setupStatus(client);
    expect(crypto.userHasCrossSigningKeys).toHaveBeenCalledWith("@me:hs", true);
  });
});

describe("setting up", () => {
  it("creates an identity, stores it under the new key, and starts a backup", async () => {
    const f = fake({ serverKeys: false, privateLocal: false, defaultKey: null, backup: false });
    await setUpEncryption(f.client, KEY);
    expect(f.uploads).toEqual([null]);
    expect(f.crypto.bootstrapCrossSigning.mock.calls[0][0]).not.toHaveProperty("setupNewCrossSigning");
    expect(f.crypto.bootstrapSecretStorage.mock.calls[0][0]).toMatchObject({ setupNewKeyBackup: true });
    expect(f.crypto.bootstrapSecretStorage.mock.calls[0][0]).not.toHaveProperty("setupNewSecretStorage");
    expect(f.stored()?.[1]).toBe(KEY.privateKey);
  });

  it("forgets the key afterwards, and never takes one outside setup", async () => {
    const f = fake({ serverKeys: false, privateLocal: false, defaultKey: null, backup: false });
    await setUpEncryption(f.client, KEY);
    const ask = () => f.callbacks.getSecretStorageKey!({ keys: { "new-key": {} as never } }, "x");
    expect(await ask()).toBeNull();
    f.callbacks.cacheSecretStorageKey!("new-key", {} as never, KEY.privateKey);
    expect(await ask()).toBeNull();
  });

  it("keeps an existing backup", async () => {
    const f = fake({ serverKeys: false, privateLocal: false, defaultKey: null, backup: true });
    await setUpEncryption(f.client, KEY);
    expect(f.crypto.bootstrapSecretStorage.mock.calls[0][0]).toMatchObject({ setupNewKeyBackup: false });
  });

  it("finishes an earlier setup without touching the identity", async () => {
    const f = fake({ serverKeys: true, privateLocal: true, defaultKey: null, backup: false });
    await setUpEncryption(f.client, KEY);
    expect(f.crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
    expect(f.crypto.bootstrapSecretStorage).toHaveBeenCalled();
  });

  it("changes nothing for an account that's already set up", async () => {
    for (const w of [
      { serverKeys: true, privateLocal: false, defaultKey: null, backup: false },
      { serverKeys: true, privateLocal: true, defaultKey: "k", backup: false },
    ]) {
      const f = fake(w);
      await expect(setUpEncryption(f.client, KEY)).rejects.toBeInstanceOf(SetupError);
      expect(f.crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
      expect(f.crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
    }
  });

  it("refuses, and doesn't retry, when the server wants more auth (keys appeared meanwhile)", async () => {
    const f = fake({ serverKeys: false, privateLocal: false, defaultKey: null, backup: false, uploadRefused: true });
    await expect(setUpEncryption(f.client, KEY)).rejects.toBeInstanceOf(SetupError);
    expect(f.uploads).toEqual([null]);
    expect(f.crypto.bootstrapSecretStorage).not.toHaveBeenCalled();
  });
});
