import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import type { MatrixClient } from "matrix-js-sdk";
import { VerificationPhase, VerificationRequestEvent, type VerificationRequest } from "matrix-js-sdk/lib/crypto-api";
import { encodeRecoveryKey } from "matrix-js-sdk/lib/crypto-api/recovery-key";
import {
  RecoveryError,
  cryptoCallbacksFor,
  deviceTrust,
  followVerification,
  restoreBackup,
  unlockWithRecovery,
  type VerificationView,
} from "./verification";

const KEY = new Uint8Array(32).fill(7);
const RECOVERY = encodeRecoveryKey(KEY)!;
const ALL = ["m.cross_signing.master", "m.cross_signing.self_signing", "m.cross_signing.user_signing"];

function fakeClient(opts: { stored?: string[]; decryptable?: string[]; keyMatches?: boolean; backupStored?: boolean } = {}) {
  const stored = new Set(opts.stored ?? ALL);
  const decryptable = new Set(opts.decryptable ?? ALL);
  let client!: MatrixClient;
  const callbacks = cryptoCallbacksFor(() => client);
  const seenKeys: unknown[] = [];
  const crypto = {
    bootstrapCrossSigning: vi.fn(async () => {}),
    loadSessionBackupPrivateKeyFromSecretStorage: vi.fn(async () => {}),
    userHasCrossSigningKeys: vi.fn(async () => true),
    getDeviceVerificationStatus: vi.fn(async () => ({ crossSigningVerified: false })),
  };
  const secretStorage = {
    getDefaultKeyId: async () => "kid",
    getKey: async () => ["kid", { passphrase: undefined }],
    checkKey: async (k: Uint8Array) => opts.keyMatches ?? k.every((b, i) => b === KEY[i]),
    isStored: async (name: string) =>
      stored.has(name) || (name === "m.megolm_backup.v1" && opts.backupStored) ? { kid: {} } : null,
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

describe("restoring the backup", () => {
  function backupClient(check: unknown, privateKey: Uint8Array | null) {
    const restoreKeyBackup = vi.fn(async (opts: { progressCallback: (p: unknown) => void }) => {
      opts.progressCallback({ stage: "load_keys", successes: 3, failures: 1, total: 10 });
      return { total: 10, imported: 3 };
    });
    const client = {
      getCrypto: () => ({
        checkKeyBackupAndEnable: async () => check,
        getSessionBackupPrivateKey: async () => privateKey,
        restoreKeyBackup,
      }),
    } as unknown as MatrixClient;
    return { client, restoreKeyBackup };
  }

  it("restores a trusted backup this device has the key to, with progress", async () => {
    const { client } = backupClient({ backupInfo: {}, trustInfo: { trusted: true } }, new Uint8Array(32));
    const progress = vi.fn();
    expect(await restoreBackup(client, progress)).toEqual({ total: 10, imported: 3 });
    expect(progress).toHaveBeenCalledWith({ done: 4, total: 10 });
  });

  it("doesn't touch an untrusted backup, or one it has no key to", async () => {
    const a = backupClient({ backupInfo: {}, trustInfo: { trusted: false } }, new Uint8Array(32));
    expect(await restoreBackup(a.client, () => {})).toBeNull();
    expect(a.restoreKeyBackup).not.toHaveBeenCalled();
    const b = backupClient({ backupInfo: {}, trustInfo: { trusted: true } }, null);
    expect(await restoreBackup(b.client, () => {})).toBeNull();
  });
});

describe("following a verification", () => {
  function fakeRequest(init: Partial<Record<string, unknown>>) {
    const e = new EventEmitter() as EventEmitter & Record<string, unknown>;
    Object.assign(e, { phase: VerificationPhase.Requested, initiatedByMe: true, accepting: false, verifier: undefined }, init);
    e.startVerification = vi.fn(async () => undefined);
    return e as unknown as VerificationRequest & { phase: VerificationPhase; emit: EventEmitter["emit"] };
  }

  it("starts comparing emoji once both are ready, when this side asked", () => {
    const req = fakeRequest({});
    const views: VerificationView["step"][] = [];
    followVerification(req, (v) => views.push(v.step));
    (req as unknown as { phase: VerificationPhase }).phase = VerificationPhase.Ready;
    req.emit(VerificationRequestEvent.Change);
    expect(req.startVerification).toHaveBeenCalledWith("m.sas.v1");
    expect(views).toEqual(["waiting", "waiting"]);
  });

  it("asks first when another device asked, and reports a mismatch", () => {
    const req = fakeRequest({ initiatedByMe: false, cancellationCode: "m.mismatched_sas" });
    const views: VerificationView[] = [];
    followVerification(req, (v) => views.push(v));
    expect(views[0].step).toBe("incoming");
    (req as unknown as { phase: VerificationPhase }).phase = VerificationPhase.Cancelled;
    req.emit(VerificationRequestEvent.Change);
    expect(views[1]).toEqual({ step: "cancelled", reason: expect.stringMatching(/didn't match/) });
    expect(req.startVerification).not.toHaveBeenCalled();
  });
});
