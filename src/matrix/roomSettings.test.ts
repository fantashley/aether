import * as freshness from "./freshness";
import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import {
  currentSettings,
  enableEncryption,
  MAX_AVATAR_BYTES,
  removeRoomAvatar,
  saveNameAndTopic,
  setRoomAvatar,
  SettingsError,
} from "./roomSettings";

export function world(opts: { state?: Record<string, Record<string, unknown>>; may?: string[]; encrypted?: boolean } = {}) {
  const state = opts.state ?? { "m.room.name": { name: "Old" }, "m.room.topic": { topic: "Old topic" } };
  const may = new Set(opts.may ?? ["m.room.name", "m.room.topic", "m.room.avatar", "m.room.encryption"]);
  const room = {
    roomId: "!r",
    hasEncryptionStateEvent: () => opts.encrypted ?? false,
    currentState: {
      getStateEvents: (type: string) => (state[type] ? { getContent: () => state[type] } : null),
      mayClientSendStateEvent: (type: string) => may.has(type),
    },
  } as unknown as Room;
  const client = {
    sendStateEvent: vi.fn(async () => ({ event_id: "$s" })),
    http: { authedRequest: vi.fn(async () => ({ content_uri: "mxc://hs/pic" })) },
  } as unknown as MatrixClient;
  return { room, client, state, may };
}

describe("reading", () => {
  it("takes only string values", () => {
    const { room } = world({ state: { "m.room.name": { name: 7 }, "m.room.topic": { topic: "Hi" }, "m.room.avatar": { url: "mxc://hs/a" } } });
    expect(currentSettings(room)).toEqual({ name: "", topic: "Hi", avatar: "mxc://hs/a", encrypted: false, history: "shared" });
  });
});

describe("name and topic", () => {
  it("sends only what changed, trimmed", async () => {
    const { room, client } = world();
    expect(await saveNameAndTopic(client, room, { name: " Old ", topic: "New topic " })).toEqual(["topic"]);
    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
    expect(client.sendStateEvent).toHaveBeenCalledWith("!r", "m.room.topic", { topic: "New topic" }, "");
  });

  it("leaves fields you didn't edit alone, even ones it couldn't save", async () => {
    const { room, client } = world({ state: { "m.room.name": { name: "Old" }, "m.room.topic": { topic: "x".repeat(5000) } }, may: ["m.room.name"] });
    expect(await saveNameAndTopic(client, room, { name: "New" })).toEqual(["name"]);
    expect(client.sendStateEvent).toHaveBeenCalledTimes(1);
  });

  it("checks every change before sending the first", async () => {
    const { room, client } = world({ may: ["m.room.name"] });
    await expect(saveNameAndTopic(client, room, { name: "New", topic: "New topic" })).rejects.toThrow("topic");
    expect(client.sendStateEvent).not.toHaveBeenCalled();
  });

  it("checks permission again before each send, saying what was saved", async () => {
    const w = world();
    vi.mocked(w.client.sendStateEvent).mockImplementationOnce(async () => {
      w.may.delete("m.room.topic"); // Demoted meanwhile.
      return { event_id: "$n" };
    });
    await expect(saveNameAndTopic(w.client, w.room, { name: "New", topic: "New topic" })).rejects.toThrow(
      "Saved the name, but you can no longer change the topic.",
    );
    expect(w.client.sendStateEvent).toHaveBeenCalledTimes(1);
  });

  it("refuses a change you may not make, or one too long, before sending anything", async () => {
    const { room, client } = world({ may: ["m.room.topic"] });
    await expect(saveNameAndTopic(client, room, { name: "New", topic: "Old topic" })).rejects.toBeInstanceOf(SettingsError);
    const ok = world();
    await expect(saveNameAndTopic(ok.client, ok.room, { name: "x".repeat(256), topic: "" })).rejects.toBeInstanceOf(SettingsError);
    await expect(saveNameAndTopic(ok.client, ok.room, { name: "Old", topic: "x".repeat(1001) })).rejects.toBeInstanceOf(SettingsError);
    expect(client.sendStateEvent).not.toHaveBeenCalled();
    expect(ok.client.sendStateEvent).not.toHaveBeenCalled();
  });
});

describe("picture", () => {
  const png = (size = 100) => new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`, new Uint8Array(size - 26)], "a.png", { type: "image/png" });

  it("uploads it unencrypted and points the room at it", async () => {
    const { room, client } = world();
    await setRoomAvatar(client, room, png());
    expect(client.sendStateEvent).toHaveBeenCalledWith("!r", "m.room.avatar", { url: "mxc://hs/pic", info: { mimetype: "image/png", size: 26 } }, "");
  });

  it("refuses other types, big files, and people who may not change it, before uploading", async () => {
    const { room, client } = world();
    await expect(setRoomAvatar(client, room, new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "a.svg", { type: "image/svg+xml" }))).rejects.toBeInstanceOf(SettingsError);
    const big = png();
    Object.defineProperty(big, "size", { value: MAX_AVATAR_BYTES + 1 });
    await expect(setRoomAvatar(client, room, big)).rejects.toBeInstanceOf(SettingsError);
    const no = world({ may: [] });
    await expect(setRoomAvatar(no.client, no.room, png())).rejects.toBeInstanceOf(SettingsError);
    await expect(removeRoomAvatar(no.client, no.room)).rejects.toBeInstanceOf(SettingsError);
    expect(client.http.authedRequest).not.toHaveBeenCalled();
    expect(no.client.http.authedRequest).not.toHaveBeenCalled();
  });

  it("doesn't use the upload if permission went while uploading", async () => {
    const w = world();
    vi.mocked(w.client.http.authedRequest).mockImplementationOnce(async () => {
      w.may.delete("m.room.avatar");
      return { content_uri: "mxc://hs/pic" };
    });
    await expect(setRoomAvatar(w.client, w.room, png())).rejects.toBeInstanceOf(SettingsError);
    expect(w.client.sendStateEvent).not.toHaveBeenCalled();
  });

  it("removes it with empty content", async () => {
    const { room, client } = world();
    await removeRoomAvatar(client, room);
    expect(client.sendStateEvent).toHaveBeenCalledWith("!r", "m.room.avatar", {}, "");
  });
});

describe("a room that isn't up to date", () => {
  it("gets no picture uploaded for it", async () => {
    const { client, room } = world({});
    const fresh = vi.spyOn(freshness, "isFresh").mockReturnValue(false);
    await expect(setRoomAvatar(client, room, new File([`GIF89a${"\0".repeat(7)},${"\0".repeat(9)}\x02\0;`], "a.png", { type: "image/png" }))).rejects.toThrow(/catching up/);
    expect(client.http.authedRequest).not.toHaveBeenCalled();
    fresh.mockRestore();
  });
});

describe("encryption", () => {
  it("turns it on with megolm, once", async () => {
    const { room, client } = world();
    await enableEncryption(client, room);
    expect(client.sendStateEvent).toHaveBeenCalledWith("!r", "m.room.encryption", { algorithm: "m.megolm.v1.aes-sha2" }, "");
    const done = world({ encrypted: true });
    await enableEncryption(done.client, done.room);
    expect(done.client.sendStateEvent).not.toHaveBeenCalled();
    const no = world({ may: [] });
    await expect(enableEncryption(no.client, no.room)).rejects.toBeInstanceOf(SettingsError);
  });
});
