import { useEffect, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import {
  CryptoEvent,
  ImportRoomKeyStage,
  type CryptoCallbacks,
  type ImportRoomKeyProgressData,
  type KeyBackupRestoreResult,
} from "matrix-js-sdk/lib/crypto-api";
import { decodeRecoveryKey } from "matrix-js-sdk/lib/crypto-api/recovery-key";
import { deriveRecoveryKeyFromPassphrase } from "matrix-js-sdk/lib/crypto-api/key-passphrase";

// Trusting this device, and getting the keys to its history (part B of #9):
// verify it from another of your devices (emoji), or unlock your secret
// storage with your recovery key; then restore your key backup.
//
// Aether never creates or resets your encryption identity: it only uses
// keys that already exist. An account with no identity is set up in
// another app for now.

// ---------------------------------------------------------------------------
// The recovery key, in memory only while it's being used.

const unlocking = new WeakMap<MatrixClient, [keyId: string, key: Uint8Array]>();

/** createClient's cryptoCallbacks: hand secret storage the key being used to unlock it, if any. */
export function cryptoCallbacksFor(getClient: () => MatrixClient): CryptoCallbacks {
  return {
    getSecretStorageKey: async ({ keys }) => {
      const k = unlocking.get(getClient());
      return k && keys[k[0]] ? [k[0], k[1] as Uint8Array<ArrayBuffer>] : null;
    },
    // The SDK hands over a recovery key it has just created; it's kept (in
    // memory) only while setting up, to store the secrets under it.
    cacheSecretStorageKey: (keyId, _info, key) => {
      const client = getClient();
      if (settingUp.has(client)) unlocking.set(client, [keyId, key]);
    },
  };
}

const settingUp = new WeakSet<MatrixClient>();

/**
 * Run `fn` with a recovery key usable for storing secrets: `known` (an
 * existing key's id and the key), or with none, the one the SDK is about to
 * create. Forget it after.
 */
export async function withRecoveryKey<T>(
  client: MatrixClient,
  known: [keyId: string, key: Uint8Array] | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (known) unlocking.set(client, known);
  else settingUp.add(client);
  try {
    return await fn();
  } finally {
    settingUp.delete(client);
    unlocking.delete(client);
  }
}

const CROSS_SIGNING_SECRETS = ["m.cross_signing.master", "m.cross_signing.self_signing", "m.cross_signing.user_signing"];
const BACKUP_SECRET = "m.megolm_backup.v1";

// ---------------------------------------------------------------------------
// Where this device stands.

export type DeviceTrust =
  | { kind: "off" } // Encryption isn't running here.
  | { kind: "checking" }
  | { kind: "verified" }
  | { kind: "unverified"; recovery: boolean } // recovery: secret storage holds the cross-signing keys.
  | { kind: "no-identity" }; // No one has set up encryption for this account yet.

export async function deviceTrust(client: MatrixClient): Promise<DeviceTrust> {
  const crypto = client.getCrypto();
  const deviceId = client.getDeviceId();
  if (!crypto || !deviceId) return { kind: "off" };
  const me = client.getSafeUserId();
  if (!(await crypto.userHasCrossSigningKeys(me, true))) return { kind: "no-identity" };
  const status = await crypto.getDeviceVerificationStatus(me, deviceId);
  if (status?.crossSigningVerified) return { kind: "verified" };
  return { kind: "unverified", recovery: await recoveryAvailable(client) };
}

async function recoveryAvailable(client: MatrixClient): Promise<boolean> {
  const keyId = await client.secretStorage.getDefaultKeyId();
  if (!keyId) return false;
  for (const name of CROSS_SIGNING_SECRETS) {
    const stored = await client.secretStorage.isStored(name as never);
    if (!stored?.[keyId]) return false;
  }
  return true;
}

/** This device's trust, kept up to date as keys and verifications change. */
export function useDeviceTrust(client: MatrixClient, onRecheck: (fn: () => void) => () => void): DeviceTrust {
  const [trust, setTrust] = useState<DeviceTrust>({ kind: "checking" });
  useEffect(() => {
    let current = true;
    let seq = 0;
    const check = () => {
      const mine = ++seq;
      void deviceTrust(client).then(
        (t) => current && mine === seq && setTrust(t),
        () => {},
      );
    };
    check();
    client.on(CryptoEvent.UserTrustStatusChanged, check);
    client.on(CryptoEvent.KeysChanged, check);
    client.on(CryptoEvent.DevicesUpdated, check);
    const off = onRecheck(check);
    return () => {
      current = false;
      off();
      client.off(CryptoEvent.UserTrustStatusChanged, check);
      client.off(CryptoEvent.KeysChanged, check);
      client.off(CryptoEvent.DevicesUpdated, check);
    };
  }, [client, onRecheck]);
  return trust;
}

// ---------------------------------------------------------------------------
// Unlocking with the recovery key (or the phrase it was made from).

export class RecoveryError extends Error {}

/** What unlocking with the recovery key achieved: the device is verified; the backup key may have failed apart. */
export interface RecoveryResult {
  backupError?: string;
}

/**
 * Trust this device using the recovery key: unlock secret storage, take the
 * cross-signing keys from it, and sign this device; then, apart, load the
 * key backup's key if it's stored there under the same key. Refuses, rather
 * than create new keys, if any cross-signing key isn't in secret storage
 * under this recovery key. Safe to repeat: a device already holding the
 * keys (an earlier attempt whose signature upload failed) is signed again.
 */
export async function unlockWithRecovery(client: MatrixClient, input: string): Promise<RecoveryResult> {
  const crypto = client.getCrypto();
  const deviceId = client.getDeviceId();
  if (!crypto || !deviceId) throw new RecoveryError("Encryption isn't running on this device.");
  const keyId = await client.secretStorage.getDefaultKeyId();
  const tuple = keyId ? await client.secretStorage.getKey(keyId) : null;
  if (!keyId || !tuple) throw new RecoveryError("Your account has no recovery set up.");
  const info = tuple[1];

  let key: Uint8Array<ArrayBuffer>;
  try {
    key = decodeRecoveryKey(input.trim());
  } catch {
    if (!info.passphrase) throw new RecoveryError("That isn't a recovery key.");
    key = await deriveRecoveryKeyFromPassphrase(
      input,
      info.passphrase.salt,
      info.passphrase.iterations,
      info.passphrase.bits,
    );
  }
  if (!(await client.secretStorage.checkKey(key, info))) {
    throw new RecoveryError("That recovery key or phrase doesn't match.");
  }

  const me = client.getSafeUserId();
  unlocking.set(client, [keyId, key]);
  try {
    // Every cross-signing key must be in secret storage and open with this
    // key, or bootstrapCrossSigning would make new ones.
    for (const name of CROSS_SIGNING_SECRETS) {
      const stored = await client.secretStorage.isStored(name as never);
      if (!stored?.[keyId] || !(await client.secretStorage.get(name as never))) {
        throw new RecoveryError(
          "Your recovery key doesn't unlock all of your cross-signing keys. Verify this device from another one instead.",
        );
      }
    }
    await crypto.bootstrapCrossSigning({
      // Only called to upload new keys: never, by the checks above, but refuse regardless.
      authUploadDeviceSigningKeys: async () => {
        throw new RecoveryError("Aether doesn't replace your encryption identity.");
      },
    });
    // Whether this device is signed, as the server now has it: the SDK's
    // record of our own device only shows an uploaded signature once it has
    // queried our keys again (userHasCrossSigningKeys with download forces that).
    const signed = async () => {
      await crypto.userHasCrossSigningKeys(me, true);
      return !!(await crypto.getDeviceVerificationStatus(me, deviceId))?.crossSigningVerified;
    };
    // bootstrapCrossSigning does nothing when the keys are already here (an
    // earlier attempt imported them, then failed to upload the signature):
    // sign this device then, and check that it took.
    if (!(await signed())) {
      await crypto.crossSignDevice(deviceId);
      if (!(await signed())) throw new RecoveryError("This device couldn't be signed. Try again.");
    }

    // The backup's key, apart: the device is verified whatever happens here.
    let backupError: string | undefined;
    try {
      const stored = await client.secretStorage.isStored(BACKUP_SECRET as never);
      if (stored?.[keyId]) await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
      else if (stored) backupError = "Your key backup's key is stored under an older recovery key.";
    } catch (err) {
      backupError = (err as Error).message ?? String(err);
    }
    return { backupError };
  } finally {
    unlocking.delete(client);
  }
}

// ---------------------------------------------------------------------------
// Restoring the key backup.

export type RestoreProgress = { done: number; total: number } | null;

/**
 * Restore the key backup into this device, if there is one this device can
 * open. Null when there's nothing to restore from (yet).
 */
export async function restoreBackup(
  client: MatrixClient,
  onProgress: (p: RestoreProgress) => void,
  /** Around re-filing the key, which makes the SDK announce it as newly cached: not a new key. */
  ownWrite: { during<T>(version: string, fn: () => Promise<T>): Promise<T> } = { during: (_v, fn) => fn() },
): Promise<KeyBackupRestoreResult | null> {
  const crypto = client.getCrypto();
  if (!crypto) return null;
  const check = await crypto.checkKeyBackupAndEnable();
  const version = check?.backupInfo?.version;
  // The key this device holds must be the current backup's: then the SDK
  // trusts the backup whether or not it is signed. Re-filed under the
  // current version, since restoring reads whichever version the key was
  // filed under.
  if (!check || !version || !check.trustInfo.matchesDecryptionKey) return null;
  const key = await crypto.getSessionBackupPrivateKey();
  if (!key) return null;
  await ownWrite.during(version, () => crypto.storeSessionBackupPrivateKey(key, version));
  return crypto.restoreKeyBackup({
    progressCallback: (p: ImportRoomKeyProgressData) => {
      if (p.stage === ImportRoomKeyStage.LoadKeys) onProgress({ done: p.successes + p.failures, total: p.total });
      else onProgress(null);
    },
  });
}

