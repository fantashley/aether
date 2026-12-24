import { OlmMachine, initAsync, RoomId, EncryptionSettings, UserId, DeviceId } from "@matrix-org/matrix-sdk-crypto-wasm";
import type { MatrixClient } from "matrix-js-sdk";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { exportKeys, importKeys, KeyFileError, lock, unlock } from "./keyFile";

beforeAll(async () => initAsync());

const FEW = 10; // Rounds: enough to test with.
const wrap = (bytes: Uint8Array) => `-----BEGIN MEGOLM SESSION DATA-----\n${btoa(String.fromCharCode(...bytes))}\n-----END MEGOLM SESSION DATA-----`;
const bytesOf = (file: string) => Uint8Array.from(atob(file.split("\n").slice(1, -2).join("")), (c) => c.charCodeAt(0));

describe("the file", () => {
  it.each(["[]", "é🔑".repeat(5000), ""])("opens again", async (text) => {
    const file = await lock(text, "pässword 🔑", FEW);
    expect(await unlock(file, "pässword 🔑")).toBe(text);
  });

  // From Element's own tests (MegolmExportEncryption.test.ts). The last one's counter overflows.
  it.each([
    ["plain", "password", "AXNhbHRzYWx0c2FsdHNhbHSIiIiIiIiIiIiIiIiIiIiIAAAACmIRUW2OjZ3L2l6j9h0lHlV3M2dx\ncissyYBxjsfsAndErh065A8="],
    ["Hello, World", "betterpassword", "AW1vcmVzYWx0bW9yZXNhbHT//////////wAAAAAAAAAAAAAD6KyBpe1Niv5M5NPm4ZATsJo5nghk\nKYu63a0YQ5DRhUWEKk7CcMkrKnAUiZny"],
    [
      "alphanumerically".repeat(4),
      "SWORDFISH",
      "AXllc3NhbHR5Z29vZG5lc3P//////////wAAAAAAAAAAAAAD6OIW+Je7gwvjd4kYrb+49gKCfExw\nMgJBMD4mrhLkmgAngwR1pHjbWXaoGybtiAYr0moQ93GrBQsCzPbvl82rZhaXO3iH5uHo/RCEpOqp\nPgg29363BGR+/Ripq/VCLKGNbw==",
    ],
    [
      "alphanumerically".repeat(4),
      "password".repeat(32),
      "Af//////////////////////////////////////////AAAD6IAZJy7IQ7Y0idqSw/bmpngEEVVh\ngsH+8ptgqxw6ZVWQnohr8JsuwH9SwGtiebZuBu5smPCO+RFVWH2cQYslZijXv/BEH/txvhUrrtCd\nbWnSXS9oymiqwUIGs08sXI33ZA==",
    ],
  ])("opens Element's samples, however their lines end: %s", async (text, passphrase, body) => {
    const file = `-----BEGIN MEGOLM SESSION DATA-----\n${body}\n-----END MEGOLM SESSION DATA-----`;
    expect(await unlock(file, passphrase)).toBe(text);
    expect(await unlock(`hello\r\n${file.replace(/\n/g, "\r\n")}\r\n`, passphrase)).toBe(text);
  });

  it("is locked anew each time, with as many rounds as Element uses, and the counter's top bit clear", async () => {
    const [a, b] = await Promise.all([lock("x", "p"), lock("x", "p")]);
    expect(a).not.toBe(b);
    for (const f of [a, b]) {
      expect(new DataView(bytesOf(f).buffer).getUint32(33)).toBe(500_000);
      expect(bytesOf(f)[25] & 0x80).toBe(0);
    }
  });

  it("says what's wrong with one it can't open", async () => {
    const file = await lock("secret", "right", FEW);
    const changed = (at: number, to?: number) => {
      const b = bytesOf(file);
      b[at < 0 ? b.length + at : at] = to ?? b[at < 0 ? b.length + at : at] ^ 1;
      return wrap(b);
    };
    const rounds = (n: number) => {
      const b = bytesOf(file);
      new DataView(b.buffer).setUint32(33, n);
      return wrap(b);
    };
    for (const [bad, says] of [
      ["hello", /isn't a file of/],
      [file.slice(0, 60), /damaged or incomplete/],
      [wrap(new Uint8Array(0)), /damaged or incomplete/],
      [wrap(bytesOf(file).slice(0, 60)), /damaged or incomplete/],
      [file.replace("\nA", "\n*"), /damaged or incomplete/],
      [changed(0, 2), /kind Aether can't read/],
      [rounds(0), /damaged or incomplete/],
      [rounds(4e9), /damaged or incomplete/], // It would take hours.
      [changed(3), /not the passphrase/],
      [changed(20), /not the passphrase/],
      [changed(38), /not the passphrase/],
      [changed(-1), /not the passphrase/],
    ] as const) {
      const err = await unlock(bad, "right").catch((e: unknown) => e);
      expect(err, bad).toBeInstanceOf(KeyFileError);
      expect((err as Error).message).toMatch(says);
    }
    await expect(unlock(file, "wrong")).rejects.toThrow(/not the passphrase/);
  });
});

describe("a device's keys", () => {
  const ROOM = "!r:hs";
  /** A device with real encryption, as the SDK drives it. */
  async function device(id: string) {
    const olmMachine = await OlmMachine.initialize(new UserId("@me:hs"), new DeviceId(id));
    const api = {
      olmMachine,
      exportRoomKeys: async () => JSON.parse(await olmMachine.exportRoomKeys(() => true)),
      importRoomKeysAsJson: vi.fn(async (json: string) => void (await olmMachine.importExportedRoomKeys(json, () => {}))),
    };
    const client = { getCrypto: () => api } as unknown as MatrixClient;
    const say = async (body: string) => {
      const room = new RoomId(ROOM);
      await olmMachine.shareRoomKey(room, [], new EncryptionSettings());
      const content = JSON.parse(await olmMachine.encryptRoomEvent(room, "m.room.message", JSON.stringify({ body })));
      return JSON.stringify({ type: "m.room.encrypted", event_id: "$1", sender: "@me:hs", origin_server_ts: 1, room_id: ROOM, content });
    };
    const read = async (event: string) => {
      const { DecryptionSettings, TrustRequirement } = await import("@matrix-org/matrix-sdk-crypto-wasm");
      const clear = await olmMachine.decryptRoomEvent(event, new RoomId(ROOM), new DecryptionSettings(TrustRequirement.Untrusted));
      return JSON.parse(clear.event).content.body as string;
    };
    return { client, api, say, read };
  }

  it("let another device read the messages, once their file is imported", async () => {
    const [a, b] = await Promise.all([device("A"), device("B")]);
    const event = await a.say("hello from before");
    await expect(b.read(event)).rejects.toBeTruthy();
    const { file, count } = await exportKeys(a.client, "a long passphrase");
    expect(count).toBe(1);
    expect(file).not.toContain("session_key");
    await expect(importKeys(b.client, new Blob([file]), "another passphrase")).rejects.toThrow(/not the passphrase/);
    expect(b.api.importRoomKeysAsJson).not.toHaveBeenCalled();
    expect(await importKeys(b.client, new Blob([file]), "a long passphrase")).toEqual({ count: 1, added: 1 });
    expect(await b.read(event)).toBe("hello from before");
    expect(await importKeys(b.client, new Blob([file]), "a long passphrase")).toEqual({ count: 1, added: 0 });
  });

  it("go to and from the library that Element's apps use", async () => {
    const [a, b] = await Promise.all([device("A"), device("B")]);
    const event = await a.say("hi");
    const { file } = await exportKeys(a.client, "pässword 🔑");
    const keys = JSON.parse(OlmMachine.decryptExportedRoomKeys(file, "pässword 🔑"));
    expect(keys).toMatchObject([{ room_id: ROOM, algorithm: "m.megolm.v1.aes-sha2" }]);
    const theirs = OlmMachine.encryptExportedRoomKeys(JSON.stringify(keys), "pässword 🔑", 1000);
    expect(await importKeys(b.client, new Blob([theirs]), "pässword 🔑")).toEqual({ count: 1, added: 1 });
    expect(await b.read(event)).toBe("hi");
  });

  it("aren't exported if there are none, nor imported from something else", async () => {
    const a = await device("A");
    await expect(exportKeys(a.client, "p")).rejects.toThrow(/no encryption keys/);
    await expect(exportKeys({ getCrypto: () => undefined } as unknown as MatrixClient, "p")).rejects.toThrow(/isn't working/);
    for (const text of ["{}", "junk", "null"]) await expect(importKeys(a.client, new Blob([await lock(text, "p", FEW)]), "p"), text).rejects.toThrow(/damaged/);
    expect(await importKeys(a.client, new Blob([await lock("[]", "p", FEW)]), "p")).toEqual({ count: 0, added: 0 });
    await expect(importKeys(a.client, { size: 1e9 } as Blob, "p")).rejects.toThrow(/isn't a file of/);
    expect(a.api.importRoomKeysAsJson).not.toHaveBeenCalled();
  });
});
