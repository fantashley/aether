import { useEffect, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import {
  CryptoEvent,
  ImportRoomKeyStage,
  VerificationPhase,
  VerificationRequestEvent,
  VerifierEvent,
  type CryptoCallbacks,
  type ImportRoomKeyProgressData,
  type KeyBackupRestoreResult,
  type ShowSasCallbacks,
  type VerificationRequest,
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
  };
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

/** This device's trust, kept up to date as keys and verifications change. `bump` re-checks. */
export function useDeviceTrust(client: MatrixClient): [DeviceTrust, () => void] {
  const [trust, setTrust] = useState<DeviceTrust>({ kind: "checking" });
  const [n, setN] = useState(0);
  useEffect(() => {
    let current = true;
    const check = () =>
      void deviceTrust(client).then(
        (t) => current && setTrust(t),
        () => current && setTrust({ kind: "checking" }),
      );
    check();
    client.on(CryptoEvent.UserTrustStatusChanged, check);
    client.on(CryptoEvent.KeysChanged, check);
    client.on(CryptoEvent.DevicesUpdated, check);
    return () => {
      current = false;
      client.off(CryptoEvent.UserTrustStatusChanged, check);
      client.off(CryptoEvent.KeysChanged, check);
      client.off(CryptoEvent.DevicesUpdated, check);
    };
  }, [client, n]);
  return [trust, () => setN((x) => x + 1)];
}

// ---------------------------------------------------------------------------
// Unlocking with the recovery key (or the phrase it was made from).

export class RecoveryError extends Error {}

/**
 * Trust this device using the recovery key: unlock secret storage, take the
 * cross-signing keys from it, sign this device, and load the key backup's
 * key if it's stored there too. Refuses, rather than create new keys, if any
 * cross-signing key isn't in secret storage under this recovery key.
 */
export async function unlockWithRecovery(client: MatrixClient, input: string): Promise<void> {
  const crypto = client.getCrypto();
  if (!crypto) throw new RecoveryError("Encryption isn't running on this device.");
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
    if (await client.secretStorage.isStored(BACKUP_SECRET as never)) {
      await crypto.loadSessionBackupPrivateKeyFromSecretStorage();
    }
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
): Promise<KeyBackupRestoreResult | null> {
  const crypto = client.getCrypto();
  if (!crypto) return null;
  const check = await crypto.checkKeyBackupAndEnable();
  if (!check?.backupInfo || !check.trustInfo.trusted) return null;
  if (!(await crypto.getSessionBackupPrivateKey())) return null;
  return crypto.restoreKeyBackup({
    progressCallback: (p: ImportRoomKeyProgressData) => {
      if (p.stage === ImportRoomKeyStage.LoadKeys) onProgress({ done: p.successes + p.failures, total: p.total });
      else onProgress(null);
    },
  });
}

// ---------------------------------------------------------------------------
// Verifying with another device (emoji).

export type VerificationView =
  | { step: "waiting"; request: VerificationRequest } // Sent, or accepted: waiting for the other device.
  | { step: "incoming"; request: VerificationRequest } // Another device asks.
  | { step: "ready"; request: VerificationRequest } // Both ready, nobody has started comparing.
  | { step: "emoji"; request: VerificationRequest; sas: ShowSasCallbacks }
  | { step: "done" }
  | { step: "cancelled"; reason: string };

/**
 * Follow a verification request through to done or cancelled, reporting each
 * step. Starts emoji comparison once both sides are ready if this side asked.
 * Returns a function that stops following it (it doesn't cancel it).
 */
export function followVerification(request: VerificationRequest, onView: (v: VerificationView) => void): () => void {
  let verifying = false;
  const watchVerifier = () => {
    const verifier = request.verifier;
    if (!verifier || verifying) return;
    verifying = true;
    const showSas = (sas: ShowSasCallbacks) => onView({ step: "emoji", request, sas });
    verifier.on(VerifierEvent.ShowSas, showSas);
    const existing = verifier.getShowSasCallbacks();
    if (existing) showSas(existing);
    verifier.verify().catch(() => {
      // The request's phase says how it ended.
    });
  };
  const update = () => {
    switch (request.phase) {
      case VerificationPhase.Unsent:
      case VerificationPhase.Requested:
        onView({ step: request.initiatedByMe || request.accepting ? "waiting" : "incoming", request });
        break;
      case VerificationPhase.Ready:
        if (request.initiatedByMe && !request.verifier) {
          onView({ step: "waiting", request });
          void request.startVerification("m.sas.v1").then(watchVerifier, () => {});
        } else onView({ step: "ready", request });
        break;
      case VerificationPhase.Started:
        if (!request.verifier) onView({ step: "waiting", request });
        watchVerifier();
        break;
      case VerificationPhase.Done:
        onView({ step: "done" });
        break;
      case VerificationPhase.Cancelled:
        onView({ step: "cancelled", reason: cancelReason(request) });
        break;
    }
  };
  request.on(VerificationRequestEvent.Change, update);
  update();
  return () => request.off(VerificationRequestEvent.Change, update);
}

function cancelReason(request: VerificationRequest): string {
  switch (request.cancellationCode) {
    case "m.mismatched_sas":
      return "The emoji didn't match, so the devices weren't verified.";
    case "m.timeout":
      return "The other device didn't answer in time.";
    case "m.user":
      return "Verification was cancelled.";
    default:
      return "Verification was cancelled.";
  }
}
