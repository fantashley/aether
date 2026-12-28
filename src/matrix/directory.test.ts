import { describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";
import { PAGE_SIZE, joinListedRoom, searchPublicRooms, toPublicRoom, type PublicRoom } from "./directory";

describe("reading the directory", () => {
  it("reads a room, naming it by name, else alias, else ID", () => {
    const r = toPublicRoom(
      { room_id: "!a:hs", name: " Lobby ", topic: "Say hi", canonical_alias: "#lobby:other.org", avatar_url: "mxc://hs/x", num_joined_members: 42, room_type: "m.space", join_rule: "public" },
      "home.org",
    )!;
    expect(r).toEqual({
      roomId: "!a:hs",
      name: "Lobby",
      topic: "Say hi",
      alias: "#lobby:other.org",
      avatarUrl: "mxc://hs/x",
      members: 42,
      isSpace: true,
      askToJoin: false,
      mayJoin: false,
      via: ["other.org", "hs", "home.org"],
    });
    expect(toPublicRoom({ room_id: "!b", aliases: ["nope", "#b:hs"], num_joined_members: 1 }, null)!.name).toBe("#b:hs");
    expect(toPublicRoom({ room_id: "!c" }, null)!.name).toBe("!c");
  });

  it("knows a room that takes asking, and leaves out what it can't use", () => {
    expect(toPublicRoom({ room_id: "!a", join_rule: "knock" }, null)).toMatchObject({ askToJoin: true, mayJoin: false });
    expect(toPublicRoom({ room_id: "!a", join_rule: "knock_restricted" }, null)).toMatchObject({ askToJoin: true, mayJoin: true });
    expect(toPublicRoom({ room_id: "!a", avatar_url: "https://evil/x", num_joined_members: -3 }, null)).toMatchObject({ avatarUrl: undefined, members: 0 });
    expect(toPublicRoom({ room_id: "#notanid" }, null)).toBeNull();
    expect(toPublicRoom({ name: "no id" }, null)).toBeNull();
    expect(toPublicRoom(null, null)).toBeNull();
  });

  it("asks for a page, filtered when searching, and says where the next starts", async () => {
    const publicRooms = vi.fn(async () => ({ chunk: [{ room_id: "!a" }, { bad: true }], next_batch: "n2" }));
    const client = { publicRooms, getDomain: () => "hs" } as unknown as MatrixClient;
    const page = await searchPublicRooms(client, "  cats ", "n1");
    expect(publicRooms).toHaveBeenCalledWith({ limit: PAGE_SIZE, since: "n1", filter: { generic_search_term: "cats" } });
    expect(page.rooms.map((r) => r.roomId)).toEqual(["!a"]);
    expect(page.next).toBe("n2");
    await searchPublicRooms(client, "");
    expect(publicRooms).toHaveBeenLastCalledWith({ limit: PAGE_SIZE, since: undefined, filter: {} });
  });
});

describe("joining from the directory", () => {
  const room = (askToJoin: boolean, mayJoin = false): PublicRoom => ({ roomId: "!a", name: "A", members: 1, isSpace: false, askToJoin, mayJoin, via: ["hs"] });

  it("joins an open room through its servers, and asks to join one that takes asking", async () => {
    const client = { joinRoom: vi.fn(async () => ({})), knockRoom: vi.fn(async () => ({ room_id: "!a" })) } as unknown as MatrixClient;
    expect(await joinListedRoom(client, room(false))).toBe(true);
    expect(client.joinRoom).toHaveBeenCalledWith("!a", { viaServers: ["hs"] });
    expect(await joinListedRoom(client, room(true))).toBe(false);
    expect(client.knockRoom).toHaveBeenCalledWith("!a", { viaServers: ["hs"] });
    expect(client.joinRoom).toHaveBeenCalledOnce(); // Not tried where everyone has to ask.
  });

  it("joins without asking where the server lets you, as a member of a space the room names", async () => {
    const client = { joinRoom: vi.fn(async () => ({})), knockRoom: vi.fn() } as unknown as MatrixClient;
    expect(await joinListedRoom(client, room(true, true))).toBe(true);
    expect(client.joinRoom).toHaveBeenCalledWith("!a", { viaServers: ["hs"] });
    expect(client.knockRoom).not.toHaveBeenCalled();
  });

  it("asks there if the server refuses, whatever it calls that, but not if it's rate limiting, didn't answer or wasn't asked", async () => {
    const refusing = (errcode?: string, httpStatus?: number) =>
      ({ joinRoom: vi.fn(async () => Promise.reject(Object.assign(new Error("no"), { errcode, httpStatus }))), knockRoom: vi.fn(async () => ({ room_id: "!a" })) }) as unknown as MatrixClient;
    // The last is what Synapse says (502) once no other server could let you in.
    for (const errcode of ["M_FORBIDDEN", "M_UNABLE_TO_AUTHORISE_JOIN", "M_UNABLE_TO_GRANT_JOIN", "M_UNKNOWN"]) {
      const client = refusing(errcode);
      expect(await joinListedRoom(client, room(true, true))).toBe(false);
      expect(client.knockRoom).toHaveBeenCalledWith("!a", { viaServers: ["hs"] });
    }
    for (const other of [refusing("M_LIMIT_EXCEEDED"), refusing("M_UNKNOWN", 429), refusing(), refusing("AETHER_NOT_FRESH", 409)]) {
      await expect(joinListedRoom(other, room(true, true))).rejects.toThrow("no");
      expect(other.knockRoom).not.toHaveBeenCalled();
    }
  });
});
