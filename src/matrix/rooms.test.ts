import { describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import { createRoom, existingDm, joinByAddress, parseMatrixLink, parseRoomAddress, parseUserId, startDm, StartError } from "./rooms";

describe("reading what people type", () => {
  it("takes user IDs and matrix.to links to them", () => {
    expect(parseUserId(" @bob:example.org ")).toBe("@bob:example.org");
    expect(parseUserId("https://matrix.to/#/@bob:example.org")).toBe("@bob:example.org");
    expect(parseUserId("https://matrix.to/#/%40bob%3Aexample.org")).toBe("@bob:example.org");
    expect(parseUserId("@bob:[::1]:8448")).toBe("@bob:[::1]:8448");
    expect(parseUserId("@bob:[2001:db8::1]")).toBe("@bob:[2001:db8::1]");
    expect(parseUserId("@support:example.org")).toBe("@support:example.org");
    expect(parseUserId("@bob:10.0.0.1:443")).toBe("@bob:10.0.0.1:443");
    for (const bad of [
      "bob",
      "@bob",
      "@bob:",
      "@bo b:example.org",
      "@bob:example.org?x",
      "@bob:example.org:bad",
      "@bob:example.org:123456",
      "@bob:[ab]",
      "@bob:[:::]",
      "@bob:[::1",
      "@bob:[::1]x",
      "#room:example.org",
      "https://evil.example/#/@bob:x",
      "http://matrix.to/#/@bob:x",
      "https://matrix.to/#/%",
      "https://matrix.to/#/%40bob%3",
      "https://matrix.to/#/%C3%28",
    ]) {
      expect(parseUserId(bad)).toBeNull();
    }
  });

  it("takes room aliases, IDs and links with their via servers", () => {
    expect(parseRoomAddress("#lounge:example.org")).toEqual({ idOrAlias: "#lounge:example.org", via: [] });
    expect(parseRoomAddress("!abc:example.org")).toEqual({ idOrAlias: "!abc:example.org", via: [] });
    expect(parseRoomAddress("https://matrix.to/#/!abc:example.org?via=a.org&via=b.org")).toEqual({
      idOrAlias: "!abc:example.org",
      via: ["a.org", "b.org"],
    });
    expect(parseRoomAddress("https://matrix.to/#/%23lounge%3Aexample.org")).toEqual({ idOrAlias: "#lounge:example.org", via: [] });
    expect(parseRoomAddress("!aBc123-_.~+/=")).toEqual({ idOrAlias: "!aBc123-_.~+/=", via: [] });
    // Letters that a lost escape would swallow, raw and in a link.
    expect(parseRoomAddress("#support:example.org")).toEqual({ idOrAlias: "#support:example.org", via: [] });
    expect(parseRoomAddress("https://matrix.to/#/%23support%3Aexample.org")).toEqual({ idOrAlias: "#support:example.org", via: [] });
    expect(parseRoomAddress("https://matrix.to/#/!abc:hs?via=[2001:db8::1]:8448")).toEqual({
      idOrAlias: "!abc:hs",
      via: ["[2001:db8::1]:8448"],
    });
    for (const bad of [
      "lounge",
      "#lounge",
      "@bob:example.org",
      "https://example.org/#/#lounge:x",
      "#room:example.org:bad",
      "#two words:example.org",
      "https://matrix.to/#/%23two%20words%3Aexample.org",
      "#room:[:::]",
      "https://matrix.to/#/!abc:hs?via=[12]",
      "!abc?bad",
      "!abc:bad/host",
      "https://matrix.to/#/!abc:hs?via=user%40example.org",
      "https://matrix.to/#/!abc:hs?via=",
      "https://matrix.to/#/%",
      "https://matrix.to/#/%E0%A4%A",
    ]) {
      expect(parseRoomAddress(bad)).toBeNull();
    }
  });
});

function fakeClient(
  opts: {
    direct?: Record<string, unknown>;
    rooms?: Record<string, { mine: string; theirs?: string; lazy?: boolean; loadFails?: boolean }>;
    profile?: "ok" | "missing" | "hidden";
  } = {},
) {
  // The server's list, and the one sync last brought.
  let direct: Record<string, unknown> = opts.direct ?? {};
  let synced = direct;
  let syncing = true;
  const listeners = new Set<() => void>();
  const client = {
    getUserId: () => "@me:hs",
    getAccountData: vi.fn(() => ({ getContent: () => synced })),
    http: { authedRequest: vi.fn(async () => direct) },
    setAccountDataRaw: vi.fn(async (_t: string, c: Record<string, unknown>) => {
      direct = c;
      if (!syncing) return;
      setTimeout(() => {
        synced = c;
        listeners.forEach((f) => f());
      }, 0);
    }),
    on: (_e: string, f: () => void) => listeners.add(f),
    off: (_e: string, f: () => void) => listeners.delete(f),
    getRoom: (id: string) => {
      const r = opts.rooms?.[id];
      if (!r) return null;
      // A lazy room knows their membership only once members are loaded.
      let loaded = !r.lazy;
      return {
        getMyMembership: () => r.mine,
        getMember: () => (loaded && r.theirs ? { membership: r.theirs } : null),
        loadMembersIfNeeded: vi.fn(async () => {
          if (r.loadFails) throw new Error("offline");
          loaded = true;
        }),
      };
    },
    getProfileInfo: vi.fn(async () => {
      if (opts.profile === "missing") throw Object.assign(new Error("404"), { data: { errcode: "M_NOT_FOUND" } });
      if (opts.profile === "hidden") throw Object.assign(new Error("403"), { data: { errcode: "M_FORBIDDEN" } });
      return {};
    }),
    createRoom: vi.fn(async () => ({ room_id: "!new:hs" })),
    joinRoom: vi.fn(async (id: string) => ({ roomId: id.startsWith("!") ? id : "!joined:hs" })),
  } as unknown as MatrixClient;
  return {
    client,
    direct: () => direct,
    setDirect: (d: Record<string, unknown>) => void (direct = d),
    stopSync: () => void (syncing = false),
  };
}

describe("direct messages", () => {
  it("reuses a DM you're both still in", async () => {
    const { client } = fakeClient({
      direct: { "@bob:hs": ["!left:hs", "!gone:hs", "!dm:hs"] },
      rooms: { "!left:hs": { mine: "leave", theirs: "join" }, "!gone:hs": { mine: "join", theirs: "leave" }, "!dm:hs": { mine: "join", theirs: "invite" } },
    });
    expect(await existingDm(client, "@bob:hs")).toBe("!dm:hs");
  });

  it("loads members it hasn't got yet before ruling a DM out", async () => {
    const f = fakeClient({ direct: { "@bob:hs": ["!dm:hs"] }, rooms: { "!dm:hs": { mine: "join", theirs: "join", lazy: true } } });
    expect(await startDm(f.client, "@bob:hs")).toBe("!dm:hs");
    expect(f.client.createRoom).not.toHaveBeenCalled();
  });

  it("creates nothing when it can't load them", async () => {
    const f = fakeClient({
      direct: { "@bob:hs": ["!dm:hs"] },
      rooms: { "!dm:hs": { mine: "join", theirs: "join", lazy: true, loadFails: true } },
    });
    await expect(startDm(f.client, "@bob:hs")).rejects.toThrow("offline");
    expect(f.client.createRoom).not.toHaveBeenCalled();
  });

  it("creates an encrypted DM, inviting them, and records it beside the others", async () => {
    const f = fakeClient({ direct: { "@carol:hs": ["!c:hs"], "@bob:hs": ["!old:hs"] } });
    expect(await startDm(f.client, "@bob:hs")).toBe("!new:hs");
    expect(f.client.createRoom).toHaveBeenCalledWith({
      preset: "trusted_private_chat",
      is_direct: true,
      invite: ["@bob:hs"],
      initial_state: [{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }],
    });
    expect(f.direct()).toEqual({ "@carol:hs": ["!c:hs"], "@bob:hs": ["!old:hs", "!new:hs"] });
  });

  it("records it from the list as it is by then, if the first try fails", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeClient({ direct: {} });
      const raw = vi.mocked(f.client.setAccountDataRaw);
      raw.mockImplementationOnce(async () => {
        f.setDirect({ "@dan:hs": ["!d:hs"] }); // Another device, meanwhile.
        throw new Error("offline");
      });
      const started = startDm(f.client, "@bob:hs");
      await vi.advanceTimersByTimeAsync(3000);
      expect(await started).toBe("!new:hs");
      expect(f.direct()).toEqual({ "@dan:hs": ["!d:hs"], "@bob:hs": ["!new:hs"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps each of several, though sync brings none of them back", async () => {
    vi.useFakeTimers();
    try {
      const f = fakeClient({ direct: { "@carol:hs": ["!c:hs"] } });
      f.stopSync();
      f.setDirect({ "@carol:hs": ["!c:hs"], "@dan:hs": ["!d:hs"] }); // Another device's, not synced here.
      vi.mocked(f.client.createRoom).mockResolvedValueOnce({ room_id: "!one:hs" }).mockResolvedValueOnce({ room_id: "!two:hs" }).mockResolvedValueOnce({ room_id: "!three:hs" });
      const both = [startDm(f.client, "@bob:hs"), startDm(f.client, "@eve:hs")];
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await Promise.all(both)).toEqual(["!one:hs", "!two:hs"]);
      const third = startDm(f.client, "@fay:hs");
      await vi.advanceTimersByTimeAsync(11_000);
      await third;
      expect(f.direct()).toEqual({ "@carol:hs": ["!c:hs"], "@dan:hs": ["!d:hs"], "@bob:hs": ["!one:hs"], "@eve:hs": ["!two:hs"], "@fay:hs": ["!three:hs"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses someone who doesn't exist, or yourself, before creating anything", async () => {
    const f = fakeClient({ profile: "missing" });
    await expect(startDm(f.client, "@nobody:hs")).rejects.toBeInstanceOf(StartError);
    await expect(startDm(f.client, "@me:hs")).rejects.toBeInstanceOf(StartError);
    expect(f.client.createRoom).not.toHaveBeenCalled();
  });

  it("goes on when the server just won't share profiles", async () => {
    const f = fakeClient({ profile: "hidden" });
    expect(await startDm(f.client, "@bob:hs")).toBe("!new:hs");
  });
});

describe("rooms", () => {
  it("makes private rooms encrypted, and public ones not", async () => {
    const f = fakeClient();
    await createRoom(f.client, { name: " Plans ", topic: " ", isPublic: false });
    expect(f.client.createRoom).toHaveBeenLastCalledWith({
      name: "Plans",
      preset: "private_chat",
      initial_state: [{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }],
    });
    await createRoom(f.client, { name: "Lounge", topic: "hi", isPublic: true });
    expect(f.client.createRoom).toHaveBeenLastCalledWith({ name: "Lounge", topic: "hi", preset: "public_chat" });
    await expect(createRoom(f.client, { name: "  ", isPublic: false })).rejects.toBeInstanceOf(StartError);
  });

  it("joins by address, with a link's via servers", async () => {
    const f = fakeClient();
    expect(await joinByAddress(f.client, "https://matrix.to/#/!abc:hs?via=hs")).toBe("!abc:hs");
    expect(f.client.joinRoom).toHaveBeenLastCalledWith("!abc:hs", { viaServers: ["hs"] });
    expect(await joinByAddress(f.client, "#lounge:hs")).toBe("!joined:hs");
    await expect(joinByAddress(f.client, "lounge")).rejects.toBeInstanceOf(StartError);
  });
});

describe("matrix.to links in messages", () => {
  it("reads a room, a message in it, and its via servers", () => {
    expect(parseMatrixLink("https://matrix.to/#/!abc:example.org/$ev123?via=a.org")).toEqual({ idOrAlias: "!abc:example.org", eventId: "$ev123", via: ["a.org"] });
    expect(parseMatrixLink("https://matrix.to/#/%23lounge%3Aexample.org/%24ev%3Aexample.org")).toEqual({
      idOrAlias: "#lounge:example.org",
      eventId: "$ev:example.org",
      via: [],
    });
    expect(parseMatrixLink("https://matrix.to/#/%23lounge%3Aexample.org")).toEqual({ idOrAlias: "#lounge:example.org", eventId: undefined, via: [] });
  });

  it("refuses other links, people, and a second part that isn't an event", () => {
    expect(parseMatrixLink("https://example.org/#/!abc:example.org")).toBeNull();
    expect(parseMatrixLink("https://matrix.to/#/@bob:example.org")).toBeNull();
    expect(parseMatrixLink("https://matrix.to/#/!abc:example.org/notanevent")).toBeNull();
    expect(parseMatrixLink("https://matrix.to/other#/!abc:example.org/$ev")).toBeNull();
    expect(parseMatrixLink("https://matrix.to/#/!abc:example.org/$ev/extra")).toBeNull();
  });
});
