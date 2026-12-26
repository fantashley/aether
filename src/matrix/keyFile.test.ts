import { OlmMachine, initAsync, RoomId, EncryptionSettings, UserId, DeviceId } from "@matrix-org/matrix-sdk-crypto-wasm";
import type { MatrixClient } from "matrix-js-sdk";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { exportKeys, importKeys, KeyFileError, lock, unlock } from "./keyFile";
import { endTurns, KeysClosed, takeTurns } from "./keyWrites";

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
    expect(await importKeys(b.client, new Blob([file]), "a long passphrase")).toEqual({ count: 1, added: 1, skipped: 0 });
    expect(await b.read(event)).toBe("hello from before");
    expect(await importKeys(b.client, new Blob([file]), "a long passphrase")).toEqual({ count: 1, added: 0, skipped: 0 });
  });

  it("go to and from the library that Element's apps use", async () => {
    const [a, b] = await Promise.all([device("A"), device("B")]);
    const event = await a.say("hi");
    const { file } = await exportKeys(a.client, "pässword 🔑");
    const keys = JSON.parse(OlmMachine.decryptExportedRoomKeys(file, "pässword 🔑"));
    expect(keys).toMatchObject([{ room_id: ROOM, algorithm: "m.megolm.v1.aes-sha2" }]);
    const theirs = OlmMachine.encryptExportedRoomKeys(JSON.stringify(keys), "pässword 🔑", 1000);
    expect(await importKeys(b.client, new Blob([theirs]), "pässword 🔑")).toEqual({ count: 1, added: 1, skipped: 0 });
    expect(await b.read(event)).toBe("hi");
  });

  type Entry = { room_id: string; session_id: string; session_key: string; [k: string]: unknown };
  const decoded = (k: Entry) => Uint8Array.from(atob(k.session_key), (c) => c.charCodeAt(0));
  const startOf = (k: Entry) => new DataView(decoded(k).buffer).getUint32(1);
  /** The same key, but only good from the `n`th message on (n < 256: only the ratchet's last part moves). */
  async function later(k: Entry, n: number): Promise<Entry> {
    const raw = decoded(k);
    for (let i = 0; i < n; i++) {
      const key = await crypto.subtle.importKey("raw", raw.slice(101, 133), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      raw.set(new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array([3]))), 101);
    }
    new DataView(raw.buffer).setUint32(1, n);
    return { ...k, session_key: btoa(String.fromCharCode(...raw)).replace(/=+$/, "") };
  }
  const fileOf = async (...keys: unknown[]) => new Blob([await lock(JSON.stringify(keys), "p", FEW)]);
  const keyOf = async (d: Awaited<ReturnType<typeof device>>) => (await d.api.exportRoomKeys())[0] as Entry;

  it("import duplicate copies alongside another session", async () => {
    const [a, c, b] = await Promise.all([device("A"), device("C"), device("B")]);
    const msg = await a.say("first");
    await c.say("other");
    const [k, other] = await Promise.all([keyOf(a), keyOf(c)]);
    expect(await importKeys(b.client, await fileOf(k, k, other), "p")).toEqual({ count: 2, added: 2, skipped: 0 });
    expect(await b.read(msg)).toBe("first");
  });

  it("retry a usable copy in the second session", async () => {
    const [a, c, b] = await Promise.all([device("A"), device("C"), device("B")]);
    const msg = await a.say("first");
    await c.say("other");
    const [k, other] = await Promise.all([keyOf(a), keyOf(c)]);
    const bad = { ...k, forwarding_curve25519_key_chain: ["?"] };
    const result = await importKeys(b.client, await fileOf(other, bad, k), "p");
    expect(result).toEqual({ count: 2, added: 2, skipped: 0 });
    expect(await b.read(msg)).toBe("first");
  });

  it("are told apart when some can't be used", async () => {
    const [a, b, c] = await Promise.all([device("A"), device("B"), device("C")]);
    const event = await a.say("first");
    const key = await keyOf(a);
    const other = { ...key, algorithm: "m.other" };
    for (const bad of [other, null, { a: 1 }, { ...key, session_key: "AAAA" }, { ...key, session_key: "*" }]) {
      expect(await importKeys(c.client, await fileOf(bad), "p")).toEqual({ count: 1, added: 0, skipped: 1 });
    }
    // One the library itself won't read keeps no other out.
    expect(await importKeys(b.client, await fileOf({ ...key, room_id: "no room" }, key, other), "p")).toEqual({ count: 3, added: 1, skipped: 2 });
    expect(await b.read(event)).toBe("first");
    expect(await importKeys(b.client, await fileOf(other), "p")).toEqual({ count: 1, added: 0, skipped: 1 });
    expect(await importKeys(b.client, await fileOf(key, key), "p")).toEqual({ count: 1, added: 0, skipped: 0 });
  });

  it("can't be taken for another session's, which would keep its real key out", async () => {
    const [a, other, b] = await Promise.all([device("A"), device("O"), device("B")]);
    const event = await a.say("real");
    await other.say("x");
    const [key, wrong] = await Promise.all([keyOf(a), keyOf(other)]);
    expect(await importKeys(b.client, await fileOf({ ...wrong, session_id: key.session_id }), "p")).toEqual({ count: 1, added: 0, skipped: 1 });
    expect(await b.api.exportRoomKeys()).toEqual([]);
    expect(await importKeys(b.client, await fileOf(key), "p")).toEqual({ count: 1, added: 1, skipped: 0 });
    expect(await b.read(event)).toBe("real");
  });

  it("keep the earliest, in whatever order they come", async () => {
    const a = await device("A");
    const event = await a.say("first of all");
    const key = await keyOf(a);
    const five = await later(key, 5);
    for (const [i, keys] of [[key, five], [five, key]].entries()) {
      const b = await device(`B${i}`);
      expect(await importKeys(b.client, await fileOf(...keys), "p")).toEqual({ count: 1, added: 1, skipped: 0 });
      expect(await b.read(event)).toBe("first of all");
    }
    const c = await device("C");
    expect(await importKeys(c.client, await fileOf(five), "p")).toEqual({ count: 1, added: 1, skipped: 0 });
    await expect(c.read(event)).rejects.toBeTruthy();
    expect(await importKeys(c.client, await fileOf(key), "p")).toEqual({ count: 1, added: 1, skipped: 0 });
    expect(await c.read(event)).toBe("first of all");
    expect(await importKeys(c.client, await fileOf(five), "p")).toEqual({ count: 1, added: 0, skipped: 0 });
    expect(startOf(await keyOf(c))).toBe(0);
  });

  it("say so when this device's differs, and can't be replaced", async () => {
    const [a, b] = await Promise.all([device("A"), device("B")]);
    await a.say("x");
    const key = await keyOf(a);
    await importKeys(b.client, await fileOf(await later(key, 5)), "p");
    const raw = decoded(key);
    raw[10] ^= 1; // The same session, by its name, but not its key.
    const forged = { ...key, session_key: btoa(String.fromCharCode(...raw)).replace(/=+$/, "") };
    const result = await importKeys(b.client, await fileOf(forged), "p");
    expect(result).toEqual({ count: 1, added: 0, skipped: 1 });
    expect(startOf(await keyOf(b))).toBe(5);
  });

  it("say so when this device's starts earlier but isn't the same key, or not the same person's", async () => {
    const [a, b, c] = await Promise.all([device("A"), device("B"), device("C")]);
    await a.say("x");
    const key = await keyOf(a);
    const five = await later(key, 5);
    const raw = decoded(key);
    raw[110] ^= 1;
    const forged = { ...key, session_key: btoa(String.fromCharCode(...raw)).replace(/=+$/, "") };
    await importKeys(b.client, await fileOf(forged), "p");
    expect(await importKeys(b.client, await fileOf(five), "p")).toEqual({ count: 1, added: 0, skipped: 1 });
    await importKeys(c.client, await fileOf(key), "p");
    const sender = (c.api.olmMachine.identityKeys).curve25519.toBase64();
    for (const other of [{ sender_key: sender }, { sender_key: "?" }, { sender_claimed_keys: {} }]) {
      expect(await importKeys(c.client, await fileOf({ ...key, ...other }), "p"), JSON.stringify(other)).toEqual({ count: 1, added: 0, skipped: 1 });
    }
    // Both in one file: the one that went in, and the one that couldn't.
    const d = await device("D");
    expect(await importKeys(d.client, await fileOf(five, forged), "p")).toEqual({ count: 2, added: 1, skipped: 1 });
  });

  it("go in though a malformed copy comes first", async () => {
    const a = await device("A");
    const event = await a.say("hello");
    const key = await keyOf(a);
    const [start, end] = [key.sender_key as string].flatMap((k) => [k.slice(0, 5), k.slice(5)]);
    const noString = { toString: 1 };
    const bad: [unknown, number][] = [
      [{ ...key, forwarding_curve25519_key_chain: ["?"] }, 0], // Of the same key, as far as can be told: counted with it.
      [{ ...key, sender_key: `${start}=${end}` }, 1],
      [{ ...key, sender_key: 5 }, 1],
      [{ ...key, sender_key: undefined }, 1],
      [{ ...key, sender_claimed_keys: null }, 1],
      [{ ...key, sender_claimed_keys: { ed25519: noString, other: noString } }, 1],
    ];
    for (const [i, [entry, skipped]] of bad.entries()) {
      const b = await device(`B${i}`);
      // The library takes none of these.
      await expect(b.api.importRoomKeysAsJson(JSON.stringify([entry])), `${i}`).rejects.toBeTruthy();
      expect(await importKeys(b.client, await fileOf(entry, key), "p"), `${i}`).toEqual({ count: 1 + skipped, added: 1, skipped });
      expect(await b.read(event)).toBe("hello");
    }
    // It does take these, and so must we.
    const fine = [{ sender_claimed_keys: undefined }, { sender_claimed_keys: {} }, { sender_key: `${start}${end}=` }, { forwarding_curve25519_key_chain: undefined }];
    for (const [i, other] of fine.entries()) {
      const b = await device(`F${i}`);
      const file = await fileOf({ ...key, ...other });
      expect(await importKeys(b.client, file, "p"), `${i}`).toEqual({ count: 1, added: 1, skipped: 0 });
      expect(await importKeys(b.client, file, "p"), `${i}`).toEqual({ count: 1, added: 0, skipped: 0 });
      expect(await b.read(event)).toBe("hello");
    }
  });

  it("are known as the same however far apart they start", async () => {
    const a = await device("A");
    const room = new RoomId(ROOM);
    const settings = new EncryptionSettings();
    settings.rotationPeriodMessages = 10_000n;
    await a.api.olmMachine.shareRoomKey(room, [], settings);
    // The later keys, made one message at a time.
    const key = await keyOf(a);
    let raw = decoded(key);
    const hash = async (i: number, into: number) => {
      const k = await crypto.subtle.importKey("raw", raw.slice(5 + i * 32, 37 + i * 32), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      raw.set(new Uint8Array(await crypto.subtle.sign("HMAC", k, new Uint8Array([into]))), 5 + into * 32);
    };
    const at = new Map<number, Entry>();
    for (let n = 1; n <= 600; n++) {
      if (n % 256) await hash(3, 3);
      else for (const into of [3, 2]) await hash(2, into);
      raw = raw.slice();
      new DataView(raw.buffer).setUint32(1, n);
      at.set(n, { ...key, session_key: btoa(String.fromCharCode(...raw)).replace(/=+$/, "") });
    }
    // The library reads message 300 with the key from there on, so these are right.
    let event = "";
    for (let n = 0; n <= 300; n++) {
      const content = JSON.parse(await a.api.olmMachine.encryptRoomEvent(room, "m.room.message", JSON.stringify({ body: `${n}` })));
      event = JSON.stringify({ type: "m.room.encrypted", event_id: "$1", sender: "@me:hs", origin_server_ts: 1, room_id: ROOM, content });
    }
    const b = await device("B");
    expect(await importKeys(b.client, await fileOf(at.get(300)), "p")).toEqual({ count: 1, added: 1, skipped: 0 });
    expect(await b.read(event)).toBe("300");
    await importKeys(b.client, await fileOf(at.get(3)), "p");
    for (const n of [4, 255, 256, 257, 511, 512, 600]) expect(await importKeys(b.client, await fileOf(at.get(n)), "p"), `${n}`).toEqual({ count: 1, added: 0, skipped: 0 });
    await importKeys(b.client, await fileOf(key), "p");
    for (const n of [1, 256, 512, 600]) expect(await importKeys(b.client, await fileOf(at.get(n)), "p"), `${n}`).toEqual({ count: 1, added: 0, skipped: 0 });
  });

  it("don't undo a better one that arrives meanwhile, and stopping waits for them", async () => {
    const [a, b] = await Promise.all([device("A"), device("B")]);
    const event = await a.say("first");
    const key = await keyOf(a);
    const five = await later(key, 5);
    takeTurns(b.client);
    const others = Array.from({ length: 150 }, (_, i) => ({ ...key, room_id: `!${i}:hs` }));
    const file = await fileOf(five, ...others);
    let backup: Promise<unknown> | undefined;
    const put = b.api.importRoomKeysAsJson.getMockImplementation()!;
    b.api.importRoomKeysAsJson.mockImplementation((json) => {
      const going = put(json);
      backup ??= b.api.olmMachine.importBackedUpRoomKeys(new Map([[new RoomId(ROOM), new Map([[key.session_id, key]])]]), () => {}, "1");
      return going;
    });
    await importKeys(b.client, file, "p");
    await backup;
    expect(await b.read(event)).toBe("first");

    let done = false;
    const last = put(JSON.stringify(others)).then(() => void (done = true));
    const waiting = put(JSON.stringify([key]));
    const refused = expect(waiting).rejects.toBeInstanceOf(KeysClosed);
    await Promise.resolve();
    await Promise.resolve();
    await endTurns(b.client);
    expect(done).toBe(true);
    await Promise.all([last, refused]);
    await expect(importKeys(b.client, file, "p")).rejects.toBeInstanceOf(KeysClosed);
  });

  it("aren't exported if there are none, nor imported from something else", async () => {
    const a = await device("A");
    await expect(exportKeys(a.client, "p")).rejects.toThrow(/no encryption keys/);
    await expect(exportKeys({ getCrypto: () => undefined } as unknown as MatrixClient, "p")).rejects.toThrow(/isn't working/);
    for (const text of ["{}", "junk", "null"]) await expect(importKeys(a.client, new Blob([await lock(text, "p", FEW)]), "p"), text).rejects.toThrow(/damaged/);
    expect(await importKeys(a.client, new Blob([await lock("[]", "p", FEW)]), "p")).toEqual({ count: 0, added: 0, skipped: 0 });
    await expect(importKeys(a.client, { size: 1e9 } as Blob, "p")).rejects.toThrow(/too big/);
    expect(a.api.importRoomKeysAsJson).not.toHaveBeenCalled();
  });
});
