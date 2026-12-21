import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { roomDisplayName, settledRoomName } from "./roomName";

const FRIEND = "@friend:hs.example";

/** A room the SDK named `name`; by default a 1:1 with FRIEND, with no name or alias of its own. */
function room(name: string, over: { member?: string; explicit?: string; alias?: string; count?: number; other?: string } = {}) {
  return {
    name,
    myUserId: "@me:hs.example",
    currentState: { getStateEvents: () => (over.explicit ? { getContent: () => ({ name: over.explicit }) } : null) },
    getCanonicalAlias: () => over.alias ?? null,
    getInvitedAndJoinedMemberCount: () => over.count ?? 2,
    guessDMUserId: () => over.other ?? FRIEND,
    getMember: (id: string) => (id === FRIEND && over.member ? { rawDisplayName: over.member } : null),
  } as unknown as Room;
}

function client(profile: () => Promise<{ displayname?: unknown }>) {
  return { getProfileInfo: vi.fn(profile) } as unknown as MatrixClient & { getProfileInfo: ReturnType<typeof vi.fn> };
}

describe("room display names", () => {
  it("leaves ordinary room names alone, asking nobody", () => {
    const c = client(async () => ({}));
    expect(roomDisplayName(c, room("Lounge"))).toBe("Lounge");
    expect(roomDisplayName(c, room("@a:hs and 2 others"))).toBe("@a:hs and 2 others");
    expect(c.getProfileInfo).not.toHaveBeenCalled();
  });

  it("never renames a room merely titled with someone's ID", () => {
    const c = client(async () => ({ displayname: "Someone Else" }));
    // Its own m.room.name, an alias, more people, or an ID that isn't the other person's.
    expect(roomDisplayName(c, room(FRIEND, { explicit: FRIEND }))).toBe(FRIEND);
    expect(roomDisplayName(c, room(FRIEND, { alias: "#x:hs" }))).toBe(FRIEND);
    expect(roomDisplayName(c, room(FRIEND, { count: 3 }))).toBe(FRIEND);
    expect(roomDisplayName(c, room(FRIEND, { other: "@inviter:hs.example" }))).toBe(FRIEND);
    expect(c.getProfileInfo).not.toHaveBeenCalled();
  });

  it("uses the member's display name when the member is loaded", () => {
    const c = client(async () => ({}));
    expect(roomDisplayName(c, room(FRIEND, { member: "Friend" }))).toBe("Friend");
    expect(c.getProfileInfo).not.toHaveBeenCalled();
  });

  it("otherwise looks up their profile once, and uses it when it arrives", async () => {
    const c = client(async () => ({ displayname: " Friend " }));
    const r = room(FRIEND);
    expect(roomDisplayName(c, r)).toBe(FRIEND);
    expect(roomDisplayName(c, r)).toBe(FRIEND);
    await vi.waitFor(() => expect(roomDisplayName(c, r)).toBe("Friend"));
    expect(c.getProfileInfo).toHaveBeenCalledTimes(1);
    expect(c.getProfileInfo).toHaveBeenCalledWith(FRIEND, "displayname");
  });

  it("keeps the ID when there's no profile name, without asking again", async () => {
    const c = client(async () => {
      throw new Error("M_NOT_FOUND");
    });
    roomDisplayName(c, room(FRIEND));
    await vi.waitFor(() => expect(settledRoomName(c, room(FRIEND))).toBe(FRIEND));
    expect(c.getProfileInfo).toHaveBeenCalledTimes(1);
  });

  it("keeps each signed-in client's lookups apart", async () => {
    const a = client(async () => ({ displayname: "Seen by A" }));
    const b = client(async () => {
      throw new Error("M_FORBIDDEN");
    });
    const r = room(FRIEND);
    roomDisplayName(a, r);
    await vi.waitFor(() => expect(roomDisplayName(a, r)).toBe("Seen by A"));
    // B asks for itself, and A's answer never reaches it.
    roomDisplayName(b, r);
    expect(b.getProfileInfo).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(settledRoomName(b, r)).toBe(FRIEND));
  });

  it("for text that can't change later, waits for a pending lookup, but not forever", async () => {
    const c = client(async () => ({ displayname: "Friend" }));
    const pending = settledRoomName(c, room(FRIEND));
    expect(pending).toBeInstanceOf(Promise);
    await expect(pending).resolves.toBe("Friend");
    expect(settledRoomName(c, room(FRIEND))).toBe("Friend");

    vi.useFakeTimers();
    try {
      const slow = client(() => new Promise(() => {}));
      const waiting = settledRoomName(slow, room(FRIEND), 1500) as Promise<string>;
      vi.advanceTimersByTime(1500);
      await expect(waiting).resolves.toBe(FRIEND);
    } finally {
      vi.useRealTimers();
    }
  });
});
