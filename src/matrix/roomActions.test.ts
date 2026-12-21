import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { FAVORITE, LOW_PRIORITY, mentionsOnly, roomLink, setSection } from "./roomActions";

function room(over: Partial<Record<string, unknown>> = {}) {
  return {
    roomId: "!abc:hs.one",
    myUserId: "@me:hs.one",
    tags: {},
    getCanonicalAlias: () => null,
    getJoinedMembers: () => [{ userId: "@me:hs.one" }, { userId: "@a:hs.two" }, { userId: "@b:hs.three" }, { userId: "@c:hs.four" }],
    ...over,
  } as unknown as Room;
}

function client(rule?: unknown) {
  return {
    setRoomTag: vi.fn(async () => ({})),
    deleteRoomTag: vi.fn(async () => ({})),
    getRoomPushRule: vi.fn(() => rule),
  } as unknown as MatrixClient & { setRoomTag: ReturnType<typeof vi.fn>; deleteRoomTag: ReturnType<typeof vi.fn> };
}

describe("room sections", () => {
  it("favoriting a low-priority room takes it out of low priority", async () => {
    const c = client();
    await setSection(c, room({ tags: { [LOW_PRIORITY]: {} } }), FAVORITE, true);
    expect(c.setRoomTag).toHaveBeenCalledWith("!abc:hs.one", FAVORITE, {});
    expect(c.deleteRoomTag).toHaveBeenCalledWith("!abc:hs.one", LOW_PRIORITY);
  });

  it("removes only a tag the room has", async () => {
    const c = client();
    await setSection(c, room({ tags: { [FAVORITE]: {} } }), FAVORITE, false);
    expect(c.deleteRoomTag).toHaveBeenCalledWith("!abc:hs.one", FAVORITE);
    const d = client();
    await setSection(d, room(), LOW_PRIORITY, false);
    expect(d.deleteRoomTag).not.toHaveBeenCalled();
    await setSection(d, room(), LOW_PRIORITY, true);
    expect(d.deleteRoomTag).not.toHaveBeenCalled();
  });
});

describe("notifications", () => {
  it("reads a room rule that doesn't notify as mentions only", () => {
    expect(mentionsOnly(client({ actions: ["dont_notify"], enabled: true }), room())).toBe(true);
    expect(mentionsOnly(client({ actions: [], enabled: true }), room())).toBe(true);
    expect(mentionsOnly(client({ actions: ["notify"], enabled: true }), room())).toBe(false);
    expect(mentionsOnly(client({ actions: [], enabled: false }), room())).toBe(false);
    expect(mentionsOnly(client(undefined), room())).toBe(false);
  });
});

describe("room links", () => {
  it("uses the alias when there is one", () => {
    expect(roomLink(room({ getCanonicalAlias: () => "#lounge:hs.one" }))).toBe("https://matrix.to/#/%23lounge%3Ahs.one");
  });

  it("otherwise links the id, with up to three servers to join through", () => {
    expect(roomLink(room())).toBe("https://matrix.to/#/!abc%3Ahs.one?via=hs.one&via=hs.two&via=hs.three");
  });
});
