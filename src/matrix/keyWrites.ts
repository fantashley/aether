// Message keys come to this device from sync, from your key backup and from
// files. The crypto library compares what comes with what it has, and only
// then writes a whole batch: two at once, and the worse copy of a key could
// replace the better one. So here they take turns, and stopping waits for the
// one under way.
import type { MatrixClient } from "matrix-js-sdk";

/** Everything in the library that writes message keys it was given. */
const WRITERS = ["receiveSyncChanges", "receiveSyncChangesMsc4186", "receiveRoomKeyBundle", "importExportedRoomKeys", "importBackedUpRoomKeys", "importRoomKeys"];

type Writer = (...args: unknown[]) => Promise<unknown>;
interface Turns {
  last: Promise<unknown>;
  stopped: boolean;
}
const turns = new WeakMap<object, Turns>();

/** Aether let go of this device's keys before this write's turn came. */
export class KeysClosed extends Error {
  constructor() {
    super("Aether has stopped using this device's keys here.");
  }
}

// The SDK keeps the library to itself (as in keyCounts).
const machineOf = (client: MatrixClient) => (client.getCrypto?.() as unknown as { olmMachine?: Record<string, Writer | undefined> } | undefined)?.olmMachine;

/** Told how a sync's keys fared: null once they're saved, or why they weren't. Called before the SDK hears of it. */
export type OnSyncKeys = (err: Error | null) => void;

/** From here on, this client's writes of message keys take turns. Call it once encryption has started, before syncing. */
export function takeTurns(client: MatrixClient, onSyncKeys?: OnSyncKeys): void {
  const machine = machineOf(client);
  if (!machine || turns.has(machine)) return;
  const t: Turns = { last: Promise.resolve(), stopped: false };
  turns.set(machine, t);
  for (const name of WRITERS) {
    const write = machine[name];
    if (typeof write !== "function") continue;
    machine[name] = (...args) => {
      const mine = t.last.then(async () => {
        if (t.stopped) throw new KeysClosed();
        if (!onSyncKeys || !name.startsWith("receiveSyncChanges")) return write.apply(machine, args);
        let done: unknown;
        try {
          done = await write.apply(machine, args);
        } catch (err) {
          // The library may throw anything, or before it returns a promise.
          onSyncKeys(err instanceof Error ? err : new Error(String(err)));
          throw err;
        }
        onSyncKeys(null);
        return done;
      });
      t.last = mine.catch(() => {});
      return mine;
    };
  }
}

/** Start no more writes; resolves once the one under way is done. */
export async function endTurns(client: MatrixClient): Promise<void> {
  const machine = machineOf(client);
  const t = machine && turns.get(machine);
  if (!t) return;
  t.stopped = true;
  await t.last;
}
