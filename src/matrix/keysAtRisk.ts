// What signing out here would do to your encrypted messages. Signing out
// deletes this device's keys, so the history can be read again only from a
// key backup that holds them all, and that something can open.
import type { MatrixClient } from "matrix-js-sdk";
import { readDevices, readStandings } from "./devices";
import { hasKeyBackup } from "./setup";
import { recoveryStored } from "./verification";

export type KeysAtRisk =
  /**
   * This device has sent them all to the backup of this version. (It can't
   * tell whether any were deleted from it since.) Whether you can open it is
   * another matter: with `recovery` (see recoveryStored) your recovery key
   * should, though only checkRecoveryKey proves it, and with `device` another
   * verified device might.
   */
  | { kind: "backed-up"; version: string; recovery: string | null; device: boolean }
  /** This device holds no keys. */
  | { kind: "nothing" }
  /** Backup is on, and hasn't got to the last `left` keys yet. */
  | { kind: "unfinished"; left: number }
  /** Backed up, but nothing else can open the backup. */
  | { kind: "locked" }
  /** This device's keys aren't being backed up. */
  | { kind: "not-backed-up" }
  /** It couldn't be told. */
  | { kind: "unknown" };

/** How long to look into it before saying it couldn't be told: counting many keys can be slow, and the server may not answer. */
export const LOOK_MS = 10_000;

/**
 * How many keys this device holds, and how many of them the backup has. The
 * SDK keeps the count to itself, so this asks the crypto library it wraps:
 * null, never a guess, should a later version keep it elsewhere.
 */
export async function keyCounts(client: MatrixClient): Promise<{ total: number; backedUp: number } | null> {
  const machine = (client.getCrypto() as unknown as { olmMachine?: { roomKeyCounts?(): Promise<{ total: number; backedUp: number }> } } | undefined)?.olmMachine;
  const counts = await machine?.roomKeyCounts?.();
  return typeof counts?.total === "number" && typeof counts.backedUp === "number" ? { total: counts.total, backedUp: counts.backedUp } : null;
}

async function look(client: MatrixClient): Promise<KeysAtRisk> {
  const crypto = client.getCrypto();
  if (!crypto) return { kind: "unknown" };
  // Without keys to messages, it may still hold the key to a backup full of them.
  const holdsBackupKey = !!(await crypto.getSessionBackupPrivateKey());
  const before = await keyCounts(client);
  if (before?.total === 0 && !holdsBackupKey) return { kind: "nothing" };

  // Asks the server, and turns backing up on or off to match.
  const check = await crypto.checkKeyBackupAndEnable();
  // Null for no backup, and for no answer: ask again in a way that tells them apart (it throws for no answer).
  if (!check) return (await hasKeyBackup(client)) ? { kind: "unknown" } : { kind: "not-backed-up" };
  const { version, count } = check.backupInfo;
  if (!version || (await crypto.getActiveSessionBackupVersion()) !== version) return { kind: "not-backed-up" };

  // This device only remembers what it sent. If the backup has fewer, some were deleted from it.
  if (!before || typeof count !== "number" || count < before.backedUp) return { kind: "unknown" };

  const recovery = await recoveryStored(client);
  const me = client.getSafeUserId();
  const others = (await readDevices(client)).filter((d) => !d.current).map((d) => d.id);
  const standings = await readStandings(client, others);
  const known = (await crypto.getUserDeviceInfo([me])).get(me);
  // A dehydrated device is storage on the server, not something you can pick up.
  const device = others.some((id) => standings.get(id) === "verified" && known?.get(id)?.dehydrated === false);

  // Counted last: keys go on arriving while the server is asked, and the check may have turned to a new backup, which has none yet.
  const counts = await keyCounts(client);
  if (!counts) return { kind: "unknown" };
  if (counts.total > counts.backedUp) return { kind: "unfinished", left: counts.total - counts.backedUp };
  return recovery || device ? { kind: "backed-up", version, recovery, device } : { kind: "locked" };
}

/** Never fails, and never takes longer than LOOK_MS. */
export async function keysAtRisk(client: MatrixClient | null): Promise<KeysAtRisk> {
  if (!client) return { kind: "unknown" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<KeysAtRisk>((r) => (timer = setTimeout(() => r({ kind: "unknown" }), LOOK_MS)));
  try {
    return await Promise.race([look(client), late]);
  } catch {
    return { kind: "unknown" };
  } finally {
    clearTimeout(timer);
  }
}
