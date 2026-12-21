import { Method, type MatrixClient } from "matrix-js-sdk";
import type { UIAuthCallback } from "matrix-js-sdk/lib/interactive-auth";
import type { GeneratedSecretStorageKey } from "matrix-js-sdk/lib/crypto-api";
import type { SecretStorageKeyDescriptionAesV1 } from "matrix-js-sdk/lib/secret-storage";
import { withRecoveryKey } from "./verification";

// First-time encryption setup (part D of #9): for an account that has no
// cross-signing identity yet, create one on this device, keep its secrets in
// secret storage under a new recovery key, and start a key backup if the
// account has none.
//
// Never a reset. Everything that decides what may be written is read fresh
// from the server (the SDK answers some of it from sync, or turns a failed
// lookup into "none"), a failed read stops setup, and the SDK's destructive
// shortcuts (new key backup, new secret storage) are never asked for. No
// approval at the account page is needed: the homeserver asks for that only to
// replace keys, and setup stops instead.

const CROSS_SIGNING_SECRETS = ["m.cross_signing.master", "m.cross_signing.self_signing", "m.cross_signing.user_signing"];

/** Account data as the server has it now; null if there is none (or it was cleared). Throws if it can't tell. */
async function freshAccountData(client: MatrixClient, type: string): Promise<Record<string, unknown> | null> {
  const me = client.getUserId()!;
  try {
    const content = await client.http.authedRequest<Record<string, unknown>>(
      Method.Get,
      `/user/${encodeURIComponent(me)}/account_data/${encodeURIComponent(type)}`,
    );
    return content && typeof content === "object" && Object.keys(content).length > 0 ? content : null;
  } catch (e) {
    if ((e as { errcode?: string; data?: { errcode?: string } })?.data?.errcode === "M_NOT_FOUND") return null;
    throw e;
  }
}

/** Whether the account has a key backup, as the server has it now. Throws if it can't tell. */
async function hasKeyBackup(client: MatrixClient): Promise<boolean> {
  try {
    await client.http.authedRequest(Method.Get, "/room_keys/version");
    return true;
  } catch (e) {
    if ((e as { data?: { errcode?: string } })?.data?.errcode === "M_NOT_FOUND") return false;
    throw e;
  }
}

interface Account {
  /** The server has a cross-signing identity for the account. */
  identity: boolean;
  /** This device holds all three of its private keys. */
  privateLocal: boolean;
  /** The default secret storage key's id, if any. */
  defaultKeyId: string | null;
  /** Its description, if it's an AES one. */
  defaultKeyInfo: SecretStorageKeyDescriptionAesV1 | null;
  /** Every cross-signing secret is stored under the default key. */
  secretsStored: boolean;
}

async function readAccount(client: MatrixClient): Promise<Account> {
  const crypto = client.getCrypto()!;
  const me = client.getUserId()!;
  const identity = await crypto.userHasCrossSigningKeys(me, true);
  const { privateKeysCachedLocally: p } = await crypto.getCrossSigningStatus();
  const privateLocal = p.masterKey && p.selfSigningKey && p.userSigningKey;
  const def = await freshAccountData(client, "m.secret_storage.default_key");
  const defaultKeyId = typeof def?.key === "string" ? def.key : null;
  if (def && !defaultKeyId) throw new SetupError("Your account's secret storage looks damaged, so Aether won't touch it.");
  let defaultKeyInfo: SecretStorageKeyDescriptionAesV1 | null = null;
  let secretsStored = false;
  if (defaultKeyId) {
    const info = await freshAccountData(client, `m.secret_storage.key.${defaultKeyId}`);
    if (info?.algorithm === "m.secret_storage.v1.aes-hmac-sha2") defaultKeyInfo = info as unknown as SecretStorageKeyDescriptionAesV1;
    const secrets = await Promise.all(CROSS_SIGNING_SECRETS.map((t) => freshAccountData(client, t)));
    secretsStored = secrets.every((s) => {
      const enc = s?.encrypted;
      return !!enc && typeof enc === "object" && defaultKeyId in enc;
    });
  }
  return { identity, privateLocal, defaultKeyId, defaultKeyInfo, secretsStored };
}

/**
 * Where this account stands:
 * - "fresh": no identity and no recovery key: this device can set up both.
 * - "finish": an identity whose private keys are all on this device, with no
 *   recovery key yet ("new"), or with one that doesn't hold them all yet
 *   ("saved": an earlier setup stopped part-way; it needs that key back).
 * - "none": nothing this device can set up (already set up, or not safely).
 */
export type SetupStatus = "fresh" | "finish-new" | "finish-saved" | "none";

function statusOf(a: Account): SetupStatus {
  if (!a.identity) return a.defaultKeyId ? "none" : "fresh";
  if (!a.privateLocal) return "none";
  if (!a.defaultKeyId) return "finish-new";
  if (!a.secretsStored && a.defaultKeyInfo) return "finish-saved";
  return "none";
}

export async function setupStatus(client: MatrixClient): Promise<SetupStatus> {
  if (!client.getCrypto() || !client.getUserId()) return "none";
  return statusOf(await readAccount(client));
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

/** How setup went for the key backup, which is apart: the rest is set up either way. */
export type BackupOutcome = "created" | "existing" | { error: string };

/**
 * Set up encryption for the account, from this device: see the top of this
 * file. `key` is the recovery key the user has saved: a new one for "fresh"
 * and "finish-new", the earlier one for "finish-saved". Refuses, changing
 * nothing, unless the account (read again here) is in one of those states.
 */
export async function setUpEncryption(client: MatrixClient, key: GeneratedSecretStorageKey): Promise<BackupOutcome> {
  const crypto = client.getCrypto();
  const me = client.getUserId();
  const deviceId = client.getDeviceId();
  if (!crypto || !me || !deviceId) throw new SetupError("Encryption isn't running on this device.");

  let account = await readAccount(client);
  const status = statusOf(account);
  if (status === "none") {
    throw new SetupError("Encryption is already set up for your account, or can't be set up from here. Verify this device instead.");
  }

  let keyId: string | null = null;
  if (status === "finish-saved") {
    // Only the key the account's storage is locked with, never a new one.
    if (!(await client.secretStorage.checkKey(key.privateKey as Uint8Array<ArrayBuffer>, account.defaultKeyInfo!))) {
      throw new SetupError("That isn't the recovery key this setup started with.");
    }
    keyId = account.defaultKeyId;
  }

  if (status === "fresh") {
    // With no identity on the server and none here, this creates one.
    // (setupNewCrossSigning stays off: nothing here ever replaces one.)
    await crypto.bootstrapCrossSigning({ authUploadDeviceSigningKeys: uploadFirstKeys });
    // Read again: the storage must still be as it was (no default key) to add one.
    account = await readAccount(client);
    if (account.defaultKeyId) throw new SetupError("A recovery key was set up elsewhere meanwhile. Reload, then verify this device.");
  }

  return withRecoveryKey(client, keyId ? [keyId, key.privateKey] : null, async () => {
    if (keyId === null) {
      // The SDK makes a new default key only if there's none (just checked),
      // and is never told to replace one.
      await crypto.bootstrapSecretStorage({ createSecretStorageKey: async () => key, setupNewKeyBackup: false });
    } else {
      // No createSecretStorageKey: the SDK can't make a new key here, only
      // store what's missing under the existing one.
      await crypto.bootstrapSecretStorage({ setupNewKeyBackup: false });
    }

    // Check what the server now has, not the SDK's earlier record.
    await crypto.userHasCrossSigningKeys(me, true);
    if (!(await crypto.getDeviceVerificationStatus(me, deviceId))?.crossSigningVerified) {
      throw new SetupError("Setup finished, but this device didn't come out verified. Reload and check.");
    }
    if (statusOf(await readAccount(client)) !== "none") {
      throw new SetupError("Your recovery key didn't take. Try again with the same key.");
    }

    // The key backup: only if the server says, just now, that there's none.
    // (resetKeyBackup deletes any existing versions first, so not on doubt.)
    try {
      if (await hasKeyBackup(client)) return "existing";
      await crypto.resetKeyBackup();
      return "created";
    } catch (e) {
      return { error: (e as Error).message };
    }
  });
}
