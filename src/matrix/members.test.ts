import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { EventEmitter } from "events";
import { RoomMemberEvent, RoomStateEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { inviteToRoom, memberGroups, useMembers } from "./members";
import { StartError } from "./rooms";

type M = { userId: string; name: string; membership: string; powerLevel?: number };

function fakeRoom(members: M[], opts: { canInvite?: boolean; load?: () => Promise<boolean> } = {}) {
  let loaded = false;
  const listed = vi.fn();
  const room = {
    roomId: "!r",
    members,
    canInvite: vi.fn(() => opts.canInvite ?? true),
    membersLoaded: () => loaded,
    loadMembersIfNeeded: vi.fn(async () => {
      const r = await (opts.load ?? (async () => true))();
      loaded = true;
      return r;
    }),
    getMember: (id: string) => {
      if (!loaded) return null; // Lazy: unknown until loaded.
      const m = members.find((x) => x.userId === id);
      return m ? { ...m } : null;
    },
    listed,
    getMembersWithMembership: (membership: string) =>
      (listed(), members)
        .filter((m) => m.membership === membership)
        .map((m) => ({ ...m, roomId: "!r", powerLevel: m.powerLevel ?? 0, getMxcAvatarUrl: () => null })),
  };
  return room as unknown as Room & { members: M[]; listed: ReturnType<typeof vi.fn> };
}

function fakeClient(profile: "ok" | "missing" = "ok") {
  return Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getProfileInfo: vi.fn(async () => {
      if (profile === "missing") throw Object.assign(new Error("404"), { data: { errcode: "M_NOT_FOUND" } });
      return {};
    }),
    invite: vi.fn(async () => ({})),
  }) as unknown as MatrixClient;
}

describe("listing", () => {
  it("groups joined and invited, admins and moderators first, then by name", () => {
    const room = fakeRoom([
      { userId: "@zed:hs", name: "zed", membership: "join" },
      { userId: "@amy:hs", name: "Émile", membership: "join" },
      { userId: "@mod:hs", name: "Mo", membership: "join", powerLevel: 50 },
      { userId: "@boss:hs", name: "Zara", membership: "join", powerLevel: 100 },
      { userId: "@new:hs", name: "New", membership: "invite" },
      { userId: "@gone:hs", name: "Gone", membership: "leave" },
    ]);
    const { joined, invited } = memberGroups(room);
    expect(joined.map((m) => [m.userId, m.role])).toEqual([
      ["@boss:hs", "Admin"],
      ["@mod:hs", "Moderator"],
      ["@amy:hs", null],
      ["@zed:hs", null],
    ]);
    expect(invited.map((m) => m.userId)).toEqual(["@new:hs"]);
  });

  it("loads the full list first, and keeps up with changes in this room only", async () => {
    const client = fakeClient();
    const room = fakeRoom([{ userId: "@a:hs", name: "A", membership: "join" }]);
    const { result } = renderHook(() => useMembers(client, room));
    expect(result.current.status).toBe("loading");
    await waitFor(() => expect(result.current.status).toBe("ready"));
    room.members.push({ userId: "@b:hs", name: "B", membership: "join" });
    client.emit(RoomStateEvent.Members, {} as never, { roomId: "!other" } as never, {} as never);
    await new Promise((r) => setTimeout(r, 5));
    expect(result.current.status === "ready" && result.current.joined).toHaveLength(1);
    client.emit(RoomStateEvent.Members, {} as never, { roomId: "!r" } as never, {} as never);
    await waitFor(() => expect(result.current.status === "ready" && result.current.joined).toHaveLength(2));
    room.members[1].name = "Bea";
    client.emit(RoomMemberEvent.Name, {} as never, { roomId: "!r" } as never, "" as never);
    await waitFor(() =>
      expect(result.current.status === "ready" && result.current.joined.map((m) => m.name)).toEqual(["A", "Bea"]),
    );
  });

  it("ignores the member-by-member announcements of its own load, and rebuilds once per burst", async () => {
    const client = fakeClient();
    let finish!: () => void;
    const room = fakeRoom([], {
      load: () => new Promise<boolean>((r) => (finish = () => r(true))),
    });
    // The SDK counts members as loaded before announcing each one.
    (room as unknown as { membersLoaded: () => boolean }).membersLoaded = () => true;
    const { result } = renderHook(() => useMembers(client, room));
    await waitFor(() => expect(room.loadMembersIfNeeded).toHaveBeenCalled());
    for (let i = 0; i < 200; i++) {
      room.members.push({ userId: `@u${i}:hs`, name: `U${i}`, membership: "join" });
      client.emit(RoomStateEvent.Members, {} as never, { roomId: "!r" } as never, {} as never);
    }
    await new Promise((r) => setTimeout(r, 5));
    expect(room.listed).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(result.current.status === "ready" && result.current.joined).toHaveLength(200));
    const afterLoad = room.listed.mock.calls.length;
    for (let i = 0; i < 50; i++) client.emit(RoomMemberEvent.PowerLevel, {} as never, { roomId: "!r" } as never);
    await new Promise((r) => setTimeout(r, 5));
    // One rebuild lists joined and invited once each.
    expect(room.listed.mock.calls.length - afterLoad).toBe(2);
  });

  it("offers to try again when loading fails", async () => {
    const client = fakeClient();
    let fail = true;
    const room = fakeRoom([{ userId: "@a:hs", name: "A", membership: "join" }], {
      load: async () => {
        if (fail) throw new Error("offline");
        return true;
      },
    });
    const { result } = renderHook(() => useMembers(client, room));
    await waitFor(() => expect(result.current.status).toBe("failed"));
    fail = false;
    act(() => {
      if (result.current.status === "failed") result.current.retry();
    });
    await waitFor(() => expect(result.current.status).toBe("ready"));
  });
});

describe("inviting", () => {
  const people: M[] = [
    { userId: "@in:hs", name: "In", membership: "join" },
    { userId: "@asked:hs", name: "Asked", membership: "invite" },
    { userId: "@banned:hs", name: "Banned", membership: "ban" },
    { userId: "@left:hs", name: "Left", membership: "leave" },
  ];

  it("invites by ID or link, someone who left included", async () => {
    const client = fakeClient();
    const room = fakeRoom(people);
    expect(await inviteToRoom(client, room, " https://matrix.to/#/@left:hs ")).toBe("@left:hs");
    expect(client.invite).toHaveBeenCalledWith("!r", "@left:hs");
  });

  it("refuses before asking the server", async () => {
    const client = fakeClient();
    const room = fakeRoom(people);
    for (const who of ["nobody", "@in:hs", "@asked:hs", "@banned:hs"]) {
      await expect(inviteToRoom(client, room, who)).rejects.toBeInstanceOf(StartError);
    }
    await expect(inviteToRoom(fakeClient("missing"), room, "@ghost:hs")).rejects.toThrow("no one called");
    await expect(inviteToRoom(client, fakeRoom(people, { canInvite: false }), "@left:hs")).rejects.toThrow("can't invite");
    expect(client.invite).not.toHaveBeenCalled();
  });

  it("checks membership only once the members are loaded", async () => {
    const client = fakeClient();
    const room = fakeRoom(people);
    await expect(inviteToRoom(client, room, "@in:hs")).rejects.toThrow("already here");
    expect(room.loadMembersIfNeeded).toHaveBeenCalled();
  });
});
