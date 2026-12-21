import type { MatrixClient } from "matrix-js-sdk";
import type { UIAuthCallback } from "matrix-js-sdk/lib/interactive-auth";
import type { GeneratedSecretStorageKey } from "matrix-js-sdk/lib/crypto-api";
import { withNewRecoveryKey } from "./verification";

// First-time encryption setup (part D of #9): for an account that has no
// cross-signing identity yet, create one on this device, put its secrets in
// secret storage under a new recovery key, and start a key backup. Never a
// reset: an account that already has an identity, or already has a recovery
// key, is left alone (resetting is for Element, or later). No approval at the
// account page is needed for this: the homeserver asks for that only to
// replace keys.

/**
 * Where this account stands:
 * - "fresh": no cross-signing identity yet; this device can create one.
 * - "finish": an identity whose private keys are all on this device, but no
 *   recovery key to keep them in (an earlier setup stopped part-way): this
 *   device can finish.
 * - "none": nothing to set up here.
 */
export type SetupStatus = "fresh" | "finish" | "none";

export async function setupStatus(client: MatrixClient): Promise<SetupStatus> {
  const crypto = client.getCrypto();
  const me = client.getUserId();
  if (!crypto || !me) return "none";
  if (!(await crypto.userHasCrossSigningKeys(me, true))) return "fresh";
  const { privateKeysCachedLocally: p } = await crypto.getCrossSigningStatus();
  if (!(p.masterKey && p.selfSigningKey && p.userSigningKey)) return "none";
  return (await client.secretStorage.getDefaultKeyId()) ? "none" : "finish";
}

export class SetupError extends Error {}

/**
 * Upload the new cross-signing keys with no further authentication: a
 * homeserver lets an account with none add its first ones that way (MSC3967).
 * Asking for more (a password, or approval at the account page) means it
 * thinks the account has keys already, so going on would replace them:
 * refuse instead.
 */
const uploadFirstKeys: UIAuthCallback<void> = async (makeRequest) => {
  try {
    await makeRequest(null);
  } catch (err) {
    if ((err as { httpStatus?: number })?.httpStatus === 401) {
      throw new SetupError(
        "Your homeserver says this account already has encryption keys, so Aether won't replace them. Reload, then verify this device instead.",
      );
    }
    throw err;
  }
};

/**
 * Set up encryption for the account, from this device: see the top of this
 * file. `key` is the recovery key the user has saved. Refuses, changing
 * nothing, unless setupStatus is "fresh" or "finish" (checked again here).
 */
export async function setUpEncryption(client: MatrixClient, key: GeneratedSecretStorageKey): Promise<void> {
  const crypto = client.getCrypto();
  const me = client.getUserId();
  const deviceId = client.getDeviceId();
  if (!crypto || !me || !deviceId) throw new SetupError("Encryption isn't running on this device.");

  const status = await setupStatus(client);
  if (status === "none") {
    throw new SetupError("Encryption is already set up for your account. Verify this device instead.");
  }
  if (status === "fresh") {
    // With no identity on the server and none here, this creates one.
    // (setupNewCrossSigning stays off: nothing here ever replaces one.)
    await crypto.bootstrapCrossSigning({ authUploadDeviceSigningKeys: uploadFirstKeys });
  }

  // Keep a backup only if there isn't one already (whose key we may not have).
  const hasBackup = !!(await crypto.getKeyBackupInfo());
  await withNewRecoveryKey(client, () =>
    crypto.bootstrapSecretStorage({
      createSecretStorageKey: async () => key,
      setupNewKeyBackup: !hasBackup,
    }),
  );

  // Check what the server now has, not the SDK's earlier record.
  await crypto.userHasCrossSigningKeys(me, true);
  if (!(await crypto.getDeviceVerificationStatus(me, deviceId))?.crossSigningVerified) {
    throw new SetupError("Setup finished, but this device didn't come out verified. Reload and check.");
  }
  if (!(await crypto.isSecretStorageReady())) {
    throw new SetupError("Setup finished, but your recovery key didn't take. Try again.");
  }
}
