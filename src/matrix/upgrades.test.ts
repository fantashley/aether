import { describe, expect, it, vi } from "vitest";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { enterRoom, isRoomId, predecessorOf, successorOf } from "./upgrades";

const roomWith = (tomb: Record<string, unknown> | null, sender = "@admin:old.hs", pred: unknown = null) =>
  ({
    roomId: "!old:old.hs",
    currentState: { getStateEvents: (t: string) => (t === "m.room.tombstone" && tomb ? { getContent: () => tomb, getSender: () => sender } : undefined) },
    findPredecessor: () => pred,
  }) as unknown as Room;

describe("room upgrades", () => {
  it("finds the replacement room, its reason, and servers to join it through", () => {
    expect(successorOf(roomWith({ replacement_room: "!new:new.hs", body: " Upgraded " }))).toEqual({ roomId: "!new:new.hs", reason: "Upgraded", via: ["old.hs", "new.hs"] });
    expect(successorOf(roomWith({ replacement_room: "!new:old.hs", body: "" }))).toEqual({ roomId: "!new:old.hs", reason: null, via: ["old.hs"] });
  });

  it("ignores tombstones that point nowhere useful", () => {
    expect(successorOf(roomWith(null))).toBeNull();
    expect(successorOf(roomWith({ body: "gone" }))).toBeNull();
    expect(successorOf(roomWith({ replacement_room: 5 }))).toBeNull();
    expect(successorOf(roomWith({ replacement_room: "#alias:hs" }))).toBeNull();
    expect(successorOf(roomWith({ replacement_room: "!old:old.hs" }))).toBeNull();
  });

  it("takes only room IDs that could be real", () => {
    for (const ok of ["!abc:hs.org", "!abc:hs.org:8448", "!abc:[::1]", "!ZKwsYC9Kb2fWbLrCiILzP3dwK4QoN5NmmsJ9xYbOLGI"]) expect(isRoomId(ok)).toBe(true);
    for (const bad of ["!", "!:example.org", "!bad room:example.org", "!a:", "!a:bad host", "!a:hs:port", "#a:hs", "abc", 5, null, "!a\n:hs"]) expect(isRoomId(bad)).toBe(false);
    expect(successorOf(roomWith({ replacement_room: "!:example.org" }))).toBeNull();
    expect(successorOf(roomWith({ replacement_room: "!bad room:example.org" }))).toBeNull();
    expect(predecessorOf(roomWith(null, "", { roomId: "!" }))).toBeNull();
  });

  it("finds the room this one replaced", () => {
    expect(predecessorOf(roomWith(null, "", { roomId: "!older:x.hs", eventId: "$e" }))).toEqual({ roomId: "!older:x.hs", eventId: "$e", via: ["x.hs"] });
    expect(predecessorOf(roomWith(null, "", { roomId: "!older:x.hs", viaServers: ["a.hs"] }))).toEqual({ roomId: "!older:x.hs", eventId: undefined, via: ["a.hs"] });
    expect(predecessorOf(roomWith(null, "", { roomId: "!old:old.hs" }))).toBeNull();
    expect(predecessorOf(roomWith(null))).toBeNull();
  });

  it("joins a room only if we aren't in it", async () => {
    const joinRoom = vi.fn(async () => ({}));
    const client = { getRoom: (id: string) => (id === "!in:hs" ? { getMyMembership: () => "join" } : { getMyMembership: () => "leave" }), joinRoom } as unknown as MatrixClient;
    await enterRoom(client, { roomId: "!in:hs", via: [] });
    expect(joinRoom).not.toHaveBeenCalled();
    await enterRoom(client, { roomId: "!out:hs", via: ["hs"] });
    expect(joinRoom).toHaveBeenCalledWith("!out:hs", { viaServers: ["hs"] });
  });
});
