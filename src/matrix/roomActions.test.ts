import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { FAVORITE, LOW_PRIORITY, mentionsOnly, roomLink, setMentionsOnly, setSection } from "./roomActions";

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

type Mock = ReturnType<typeof vi.fn>;
/** A client whose server holds `serverTags` (what getRoomTags returns, and set/delete change). */
function client(rule?: unknown, serverTags: Record<string, object> = {}) {
  const calls: string[] = [];
  const c = {
    calls,
    getRoomTags: vi.fn(async () => ({ tags: { ...serverTags } })),
    setRoomTag: vi.fn(async (_r: string, tag: string) => (calls.push(`set ${tag}`), (serverTags[tag] = {}), {})),
    deleteRoomTag: vi.fn(async (_r: string, tag: string) => (calls.push(`delete ${tag}`), delete serverTags[tag], {})),
    getRoomPushRule: vi.fn(() => rule),
    addPushRule: vi.fn(async () => ({})),
    deletePushRule: vi.fn(async () => ({})),
    setPushRuleActions: vi.fn(async () => ({})),
    setPushRuleEnabled: vi.fn(async () => ({})),
  };
  return c as unknown as MatrixClient & { calls: string[] } & Record<
    "setRoomTag" | "deleteRoomTag" | "addPushRule" | "deletePushRule" | "setPushRuleActions" | "setPushRuleEnabled",
    Mock
  >;
}
const notFound = Object.assign(new Error("not found"), { httpStatus: 404, errcode: "M_NOT_FOUND" });

describe("room sections", () => {
  it("removes the other section's tag before adding the new one", async () => {
    const c = client(undefined, { [LOW_PRIORITY]: {} });
    await setSection(c, room(), FAVORITE, true);
    expect(c.calls).toEqual([`delete ${LOW_PRIORITY}`, `set ${FAVORITE}`]);
  });

  it("removes only tags the room has", async () => {
    const c = client();
    await setSection(c, room(), FAVORITE, true);
    expect(c.calls).toEqual([`set ${FAVORITE}`]);
    const d = client();
    await setSection(d, room(), LOW_PRIORITY, false);
    expect(d.calls).toEqual([]);
  });

  it("adds nothing if removing the other tag fails, so a room never has both", async () => {
    const c = client(undefined, { [LOW_PRIORITY]: {} });
    c.deleteRoomTag.mockRejectedValueOnce(new Error("offline"));
    await expect(setSection(c, room(), FAVORITE, true)).rejects.toThrow("offline");
    expect(c.setRoomTag).not.toHaveBeenCalled();
  });

  it("treats a tag that's gone by the time it's removed as removed", async () => {
    const c = client(undefined, { [LOW_PRIORITY]: {} });
    c.deleteRoomTag.mockRejectedValueOnce(notFound);
    await setSection(c, room(), FAVORITE, true);
    expect(c.calls).toEqual([`set ${FAVORITE}`]);
  });

  it("runs quick successive changes in order, so the last one wins", async () => {
    const server: Record<string, object> = { [LOW_PRIORITY]: {} };
    const c = client(undefined, server);
    let release: (() => void) | undefined;
    c.deleteRoomTag.mockImplementationOnce(
      (_r: string, tag: string) => new Promise((ok) => (release = () => (c.calls.push(`delete ${tag}`), delete server[tag], ok({})))),
    );
    // The synced tags never change in between; the server's do.
    const r = room({ tags: { [LOW_PRIORITY]: {} } });
    const first = setSection(c, r, FAVORITE, true);
    const second = setSection(c, r, LOW_PRIORITY, true);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(c.calls).toEqual([]);
    expect(c.deleteRoomTag).toHaveBeenCalledTimes(1);
    release!();
    await Promise.all([first, second]);
    expect(c.calls).toEqual([`delete ${LOW_PRIORITY}`, `set ${FAVORITE}`, `delete ${FAVORITE}`, `set ${LOW_PRIORITY}`]);
  });

  it("keeps going after a failed change", async () => {
    const c = client();
    c.setRoomTag.mockRejectedValueOnce(new Error("offline"));
    const r = room();
    await expect(setSection(c, r, FAVORITE, true)).rejects.toThrow("offline");
    await setSection(c, r, FAVORITE, true);
    expect(c.calls).toEqual([`set ${FAVORITE}`]);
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

  it("turns mentions only on from any rule state", async () => {
    const none = client(undefined);
    await setMentionsOnly(none, room(), true);
    expect(none.addPushRule).toHaveBeenCalledWith("global", "room", "!abc:hs.one", { actions: [] });

    const loud = client({ actions: ["notify"], enabled: true });
    await setMentionsOnly(loud, room(), true);
    expect(loud.setPushRuleActions).toHaveBeenCalledWith("global", "room", "!abc:hs.one", []);
    expect(loud.setPushRuleEnabled).not.toHaveBeenCalled();

    const off = client({ actions: ["dont_notify"], enabled: false });
    await setMentionsOnly(off, room(), true);
    expect(off.setPushRuleActions).toHaveBeenCalledWith("global", "room", "!abc:hs.one", []);
    expect(off.setPushRuleEnabled).toHaveBeenCalledWith("global", "room", "!abc:hs.one", true);
  });

  it("turns mentions only off by removing a quiet rule, of either form", async () => {
    for (const actions of [[], ["dont_notify"]]) {
      const c = client({ actions, enabled: true });
      await setMentionsOnly(c, room(), false);
      expect(c.deletePushRule).toHaveBeenCalledWith("global", "room", "!abc:hs.one");
    }
    // A rule that notifies, or is off, is already "all messages".
    for (const rule of [{ actions: ["notify"], enabled: true }, { actions: [], enabled: false }, undefined]) {
      const c = client(rule);
      await setMentionsOnly(c, room(), false);
      expect(c.deletePushRule).not.toHaveBeenCalled();
    }
  });
});

describe("room links", () => {
  it("uses the alias when there is one", () => {
    expect(roomLink(room({ getCanonicalAlias: () => "#lounge:hs.one" }))).toBe("https://matrix.to/#/%23lounge%3Ahs.one");
  });

  it("otherwise links the id, with up to three servers to join through", () => {
    expect(roomLink(room())).toBe("https://matrix.to/#/!abc%3Ahs.one?via=hs.one&via=hs.two&via=hs.three");
  });

  it("links a message after the room", () => {
    expect(roomLink(room({ getCanonicalAlias: () => "#lounge:hs.one" }), "$ev:hs.one")).toBe("https://matrix.to/#/%23lounge%3Ahs.one/%24ev%3Ahs.one");
    expect(roomLink(room(), "$ev")).toBe("https://matrix.to/#/!abc%3Ahs.one/%24ev?via=hs.one&via=hs.two&via=hs.three");
  });
});
