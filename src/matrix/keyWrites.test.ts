import type { MatrixClient } from "matrix-js-sdk";
import { expect, it } from "vitest";
import { endTurns, KeysClosed, takeTurns } from "./keyWrites";

const tick = () => new Promise((ok) => setTimeout(ok, 0));

/** A crypto library whose writes end when told to. */
function library() {
  const log: string[] = [];
  const ends: ((err?: Error) => void)[] = [];
  const write = (name: string) =>
    function (this: unknown, arg: unknown) {
      expect(this).toBe(machine);
      log.push(`${name} ${arg}`);
      return new Promise((ok, no) => ends.push((err) => (log.push(`${name} done`), err ? no(err) : ok(name))));
    };
  const machine = {
    receiveSyncChanges: write("sync"),
    importExportedRoomKeys: write("file"),
    importBackedUpRoomKeys: write("backup"),
    roomKeyCounts: async () => "counted",
  };
  const client = { getCrypto: () => ({ olmMachine: machine }) } as unknown as MatrixClient;
  return { log, ends, machine, client };
}

it("lets one write of keys begin only once the one before is done, even if that failed", async () => {
  const { log, ends, machine, client } = library();
  takeTurns(client);
  takeTurns(client); // Again changes nothing.
  const file = machine.importExportedRoomKeys(1);
  const failed = expect(file).rejects.toThrow("no");
  const backup = machine.importBackedUpRoomKeys(2);
  const sync = machine.receiveSyncChanges(3);
  await tick();
  expect(log).toEqual(["file 1"]);
  expect(await machine.roomKeyCounts()).toBe("counted"); // Reading needn't wait.
  ends[0](new Error("no"));
  await failed;
  await tick();
  expect(log).toEqual(["file 1", "file done", "backup 2"]);
  ends[1]();
  expect(await backup).toBe("backup");
  await tick();
  expect(log.slice(3)).toEqual(["backup done", "sync 3"]);
  ends[2]();
  expect(await sync).toBe("sync");
});

it("stops by waiting for the write under way, and beginning no other", async () => {
  const { log, ends, machine, client } = library();
  takeTurns(client);
  const first = machine.importExportedRoomKeys(1);
  const refused = expect(machine.importBackedUpRoomKeys(2)).rejects.toBeInstanceOf(KeysClosed);
  await tick();
  let ended = false;
  const end = endTurns(client).then(() => (ended = true));
  await tick();
  expect(ended).toBe(false);
  ends[0]();
  await Promise.all([first, refused, end]);
  await expect(machine.receiveSyncChanges(3)).rejects.toBeInstanceOf(KeysClosed);
  expect(log).toEqual(["file 1", "file done"]);
});

it("is nothing to a client without encryption", async () => {
  const client = { getCrypto: () => undefined } as unknown as MatrixClient;
  takeTurns(client);
  await endTurns(client);
});
