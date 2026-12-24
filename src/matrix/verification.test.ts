import { describe, expect, it, vi } from "vitest";
import { createClient, type MatrixClient } from "matrix-js-sdk";
import { BackupDecryptionKey } from "@matrix-org/matrix-sdk-crypto-wasm";
import { encodeBase64 } from "matrix-js-sdk/lib/base64";
import { ServerSideSecretStorageImpl } from "matrix-js-sdk/lib/secret-storage";
import { encodeRecoveryKey } from "matrix-js-sdk/lib/crypto-api/recovery-key";
import {
  RecoveryError,
  checkRecoveryKey, recoveryStored,
  cryptoCallbacksFor,
  deviceTrust,
  restoreBackup,
  unlockWithRecovery,
} from "./verification";

const KEY = new Uint8Array(32).fill(7);
const RECOVERY = encodeRecoveryKey(KEY)!;
const ALL = ["m.cross_signing.master", "m.cross_signing.self_signing", "m.cross_signing.user_signing"];

function fakeClient(
  opts: {
    stored?: string[];
    decryptable?: string[];
    keyMatches?: boolean;
    backupStored?: boolean | "older-key";
    keysAlreadyCached?: boolean;
    backupLoadFails?: boolean;
  } = {},
) {
  const stored = new Set(opts.stored ?? ALL);
  const decryptable = new Set(opts.decryptable ?? ALL);
  let client!: MatrixClient;
  const callbacks = cryptoCallbacksFor(() => client);
  const seenKeys: unknown[] = [];
  // Uploaded signatures show in the SDK's record of this device only after a keys query.
  let signed = false;
  let visible = false;
  const crypto = {
    // Like the SDK: signs this device, unless the keys were already here (then does nothing).
    bootstrapCrossSigning: vi.fn(async () => {
      if (!opts.keysAlreadyCached) signed = true;
    }),
    crossSignDevice: vi.fn(async () => {
      signed = true;
    }),
    loadSessionBackupPrivateKeyFromSecretStorage: vi.fn(async () => {
      if (opts.backupLoadFails) throw new Error("backup version gone");
    }),
    userHasCrossSigningKeys: vi.fn(async (_u?: string, download?: boolean) => {
      if (download) visible = signed;
      return true;
    }),
    getDeviceVerificationStatus: vi.fn(async () => ({ crossSigningVerified: visible })),
  };
  const secretStorage = {
    getDefaultKeyId: async () => "kid",
    getKey: async () => ["kid", { passphrase: undefined }],
    checkKey: async (k: Uint8Array) => opts.keyMatches ?? k.every((b, i) => b === KEY[i]),
    isStored: async (name: string) => {
      if (name === "m.megolm_backup.v1") {
        return opts.backupStored === "older-key" ? { oldkid: {} } : opts.backupStored ? { kid: {} } : null;
      }
      return stored.has(name) ? { kid: {} } : null;
    },
    // Reading a secret goes through the callback, like the SDK.
    get: async (name: string) => {
      const k = await callbacks.getSecretStorageKey!({ keys: { kid: {} as never } }, name);
      seenKeys.push(k);
      return k && decryptable.has(name) ? "secret" : undefined;
    },
  };
  client = {
    getCrypto: () => crypto,
    secretStorage,
    getDeviceId: () => "DEV",
    getSafeUserId: () => "@me:example.org",
  } as unknown as MatrixClient;
  return { client, crypto, seenKeys, callbacks };
}

describe("unlocking with the recovery key", () => {
  it("signs this device with the existing keys, and loads the backup key when stored", async () => {
    const { client, crypto, callbacks } = fakeClient({ backupStored: true });
    await unlockWithRecovery(client, RECOVERY);
    expect(crypto.bootstrapCrossSigning).toHaveBeenCalledTimes(1);
    expect(crypto.loadSessionBackupPrivateKeyFromSecretStorage).toHaveBeenCalled();
    // The key is gone from memory afterwards.
    expect(await callbacks.getSecretStorageKey!({ keys: { kid: {} as never } }, "x")).toBeNull();
  });

  it("never bootstraps when a cross-signing key isn't in secret storage (that would make new ones)", async () => {
    const { client, crypto } = fakeClient({ stored: ALL.slice(0, 2) });
    await expect(unlockWithRecovery(client, RECOVERY)).rejects.toBeInstanceOf(RecoveryError);
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
  });

  it("never bootstraps when a stored key doesn't open with this recovery key", async () => {
    const { client, crypto } = fakeClient({ decryptable: ALL.slice(1) });
    await expect(unlockWithRecovery(client, RECOVERY)).rejects.toBeInstanceOf(RecoveryError);
    expect(crypto.bootstrapCrossSigning).not.toHaveBeenCalled();
  });

  it("sees its own upload after querying keys again, and doesn't sign twice", async () => {
    const { client, crypto } = fakeClient();
    await unlockWithRecovery(client, RECOVERY);
    expect(crypto.crossSignDevice).not.toHaveBeenCalled();
  });

  it("signs the device itself when an earlier attempt left the keys here unsigned", async () => {
    const { client, crypto } = fakeClient({ keysAlreadyCached: true });
    await unlockWithRecovery(client, RECOVERY);
    expect(crypto.crossSignDevice).toHaveBeenCalledWith("DEV");
  });

  it("fails rather than report success when the device still isn't signed", async () => {
    const { client, crypto } = fakeClient({ keysAlreadyCached: true });
    crypto.crossSignDevice.mockImplementation(async () => {});
    await expect(unlockWithRecovery(client, RECOVERY)).rejects.toThrow(/couldn't be signed/);
  });

  it("reports a backup key problem apart, with the device verified", async () => {
    const failing = fakeClient({ backupStored: true, backupLoadFails: true });
    expect(await unlockWithRecovery(failing.client, RECOVERY)).toEqual({ backupError: "backup version gone" });
    const older = fakeClient({ backupStored: "older-key" });
    expect((await unlockWithRecovery(older.client, RECOVERY)).backupError).toMatch(/older recovery key/);
    expect(older.crypto.loadSessionBackupPrivateKeyFromSecretStorage).not.toHaveBeenCalled();
  });

  it("refuses to upload new keys even if the SDK tried", async () => {
    const { client, crypto } = fakeClient();
    await unlockWithRecovery(client, RECOVERY);
    const opts = (crypto.bootstrapCrossSigning.mock.calls[0] as unknown[])[0] as {
      authUploadDeviceSigningKeys: (f: unknown) => Promise<void>;
    };
    await expect(opts.authUploadDeviceSigningKeys(async () => {})).rejects.toBeInstanceOf(RecoveryError);
  });

  it("says so for a wrong key, or something that isn't a key", async () => {
    const wrong = encodeRecoveryKey(new Uint8Array(32).fill(9))!;
    await expect(unlockWithRecovery(fakeClient().client, wrong)).rejects.toThrow(/doesn't match/);
    await expect(unlockWithRecovery(fakeClient().client, "hello")).rejects.toThrow(/isn't a recovery key/);
  });
});

describe("this device's trust", () => {
  it("offers recovery only when all cross-signing keys are in secret storage", async () => {
    expect(await deviceTrust(fakeClient().client)).toEqual({ kind: "unverified", recovery: true });
    expect(await deviceTrust(fakeClient({ stored: ALL.slice(1) }).client)).toEqual({ kind: "unverified", recovery: false });
  });

  it("tells an account with no identity, and a verified device", async () => {
    const a = fakeClient();
    a.crypto.userHasCrossSigningKeys.mockResolvedValue(false);
    expect(await deviceTrust(a.client)).toEqual({ kind: "no-identity" });
    const b = fakeClient();
    b.crypto.getDeviceVerificationStatus.mockResolvedValue({ crossSigningVerified: true });
    expect(await deviceTrust(b.client)).toEqual({ kind: "verified" });
  });
});

describe("checking the recovery key", () => {
  // With the SDK's real crypto and secret storage; only the server is pretend.
  async function account({ inStorage, inBackup }: { inStorage: Uint8Array; inBackup: Uint8Array }) {
    const data = new Map<string, object>();
    const client = createClient({ baseUrl: "https://hs", userId: "@me:hs", accessToken: "t", deviceId: "D", fetchFn: (async () => new Response("{}", { status: 404 })) as typeof fetch });
    await client.initRustCrypto({ useIndexedDB: false });
    const writer = new ServerSideSecretStorageImpl(
      { getAccountDataFromServer: async (t: string) => data.get(t) ?? null, setAccountData: async (t: string, c: object) => (data.set(t, c), {}) } as never,
      { getSecretStorageKey: async ({ keys }) => [Object.keys(keys)[0], KEY] },
    );
    const { keyId } = await writer.addKey("m.secret_storage.v1.aes-hmac-sha2", { key: KEY });
    await writer.setDefaultKeyId(keyId);
    for (const name of ALL) await writer.store(name as never, "secret");
    await writer.store("m.megolm_backup.v1", encodeBase64(inStorage));
    const publicKey = BackupDecryptionKey.fromBase64(encodeBase64(inBackup)).megolmV1PublicKey.publicKeyBase64;
    const write = vi.fn();
    vi.spyOn(client.http, "authedRequest").mockImplementation(async (method: unknown, path: string) => {
      if (method !== "GET") return write() as never;
      if (path === "/room_keys/version") return { version: "7", algorithm: "m.megolm_backup.v1.curve25519-aes-sha2", auth_data: { public_key: publicKey } } as never;
      const found = data.get(decodeURIComponent(path.split("/").pop()!));
      if (!found) throw Object.assign(new Error("none"), { errcode: "M_NOT_FOUND" });
      return found as never;
    });
    return { client, data, write };
  }
  const now = new Uint8Array(32).fill(3);
  const old = new Uint8Array(32).fill(4);

  it("takes one that opens the server's current backup, though this device has no key to it, changing nothing", async () => {
    const { client, write } = await account({ inStorage: now, inBackup: now });
    const checked = await checkRecoveryKey(client, RECOVERY);
    expect(checked).toEqual({ version: "7", recovery: await recoveryStored(client) });
    expect(write).not.toHaveBeenCalled();
    expect(await client.getCrypto()!.getSessionBackupPrivateKey()).toBeNull();
  });

  it("refuses one that opens only the key of an earlier backup", async () => {
    const { client } = await account({ inStorage: old, inBackup: now });
    await expect(checkRecoveryKey(client, RECOVERY)).rejects.toThrow(/current message backup/);
  });

  it("refuses one that isn't the account's, or without the cross-signing keys stored", async () => {
    const { client, data } = await account({ inStorage: now, inBackup: now });
    await expect(checkRecoveryKey(client, encodeRecoveryKey(new Uint8Array(32).fill(8))!)).rejects.toThrow(/doesn't match/);
    await expect(checkRecoveryKey(client, "hello")).rejects.toThrow(/isn't a recovery key/);
    data.delete(ALL[0]);
    await expect(checkRecoveryKey(client, RECOVERY)).rejects.toThrow(/not everything needed/);
  });
});

describe("restoring the backup", () => {
  function backupClient(check: unknown, privateKey: Uint8Array | null) {
    const restoreKeyBackup = vi.fn(async (opts: { progressCallback: (p: unknown) => void }) => {
      opts.progressCallback({ stage: "load_keys", successes: 3, failures: 1, total: 10 });
      return { total: 10, imported: 3 };
    });
    const storeSessionBackupPrivateKey = vi.fn(async () => {});
    const client = {
      getCrypto: () => ({
        checkKeyBackupAndEnable: async () => check,
        getSessionBackupPrivateKey: async () => privateKey,
        storeSessionBackupPrivateKey,
        restoreKeyBackup,
      }),
    } as unknown as MatrixClient;
    return { client, restoreKeyBackup, storeSessionBackupPrivateKey };
  }
  const key = new Uint8Array(32);

  it("restores the current backup when this device's key matches it, filed under its version", async () => {
    const { client, storeSessionBackupPrivateKey } = backupClient(
      { backupInfo: { version: "7" }, trustInfo: { trusted: false, matchesDecryptionKey: true } },
      key,
    );
    const progress = vi.fn();
    expect(await restoreBackup(client, progress)).toEqual({ total: 10, imported: 3 });
    expect(storeSessionBackupPrivateKey).toHaveBeenCalledWith(key, "7");
    expect(progress).toHaveBeenCalledWith({ done: 4, total: 10 });
  });

  it("doesn't restore with a stale key, even for a trusted backup, or with no key", async () => {
    const stale = backupClient({ backupInfo: { version: "7" }, trustInfo: { trusted: true, matchesDecryptionKey: false } }, key);
    expect(await restoreBackup(stale.client, () => {})).toBeNull();
    expect(stale.restoreKeyBackup).not.toHaveBeenCalled();
    const none = backupClient({ backupInfo: { version: "7" }, trustInfo: { trusted: true, matchesDecryptionKey: true } }, null);
    expect(await restoreBackup(none.client, () => {})).toBeNull();
  });
});
