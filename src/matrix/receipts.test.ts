import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { act, renderHook } from "@testing-library/react";
import type { MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import { placeReceipts, useReceiptsVersion } from "./receipts";

const ev = (id: string, shown = true, sender = "@me:hs", ts = 0, state = false) =>
  ({ getId: () => id, getSender: () => sender, getTs: () => ts, isState: () => state, shown }) as unknown as MatrixEvent & { shown: boolean };
const shown = (e: MatrixEvent) => (e as MatrixEvent & { shown: boolean }).shown;

type R = { userId: string; eventId: string; ts?: number; type?: string };
/**
 * A room that knows receipts (by event), the SDK's latest read position per
 * person (by default each person's public receipt), and optionally some
 * members: as with lazily loaded members.
 */
function fakeRoom(receipts: R[], opts: { members?: Record<string, string>; latest?: Record<string, string | null> } = {}) {
  const latest = opts.latest ?? Object.fromEntries(receipts.filter((r) => (r.type ?? "m.read") === "m.read").map((r) => [r.userId, r.eventId]));
  return {
    getReceiptsForEvent: (e: MatrixEvent) =>
      receipts.filter((r) => r.eventId === e.getId()).map((r) => ({ type: r.type ?? "m.read", userId: r.userId, data: { ts: r.ts } })),
    getEventReadUpTo: (u: string) => latest[u] ?? null,
    getMember: (u: string) => (opts.members?.[u] ? { membership: opts.members[u] } : null),
  } as unknown as Room;
}

describe("placing read receipts", () => {
  const events = [ev("$1"), ev("$2"), ev("$reaction", false), ev("$3"), ev("$edit", false)];

  it("puts each person under the message they last read, newest first, and not you", () => {
    const room = fakeRoom([
      { userId: "@a:hs", eventId: "$3", ts: 100 },
      { userId: "@b:hs", eventId: "$3", ts: 300 },
      { userId: "@c:hs", eventId: "$1", ts: 50 },
      { userId: "@me:hs", eventId: "$3", ts: 400 },
    ]);
    const placed = placeReceipts(room, events, "@me:hs", shown);
    expect(placed.get("$3")).toEqual([{ userId: "@b:hs", ts: 300 }, { userId: "@a:hs", ts: 100 }]);
    expect(placed.get("$1")).toEqual([{ userId: "@c:hs", ts: 50 }]);
    expect(placed.has("$2")).toBe(false);
  });

  it("finds readers whose membership isn't loaded, but not people who left or were banned", () => {
    const room = fakeRoom(
      [
        { userId: "@lurker:hs", eventId: "$3", ts: 10 },
        { userId: "@gone:hs", eventId: "$3", ts: 20 },
        { userId: "@banned:hs", eventId: "$3", ts: 30 },
      ],
      { members: { "@gone:hs": "leave", "@banned:hs": "ban" } },
    );
    expect(placeReceipts(room, events, "@me:hs", shown).get("$3")).toEqual([{ userId: "@lurker:hs", ts: 10 }]);
  });

  it("places people where the SDK says they've read up to, not at an older receipt", () => {
    const room = fakeRoom(
      [
        { userId: "@a:hs", eventId: "$1", ts: 1 },
        { userId: "@a:hs", eventId: "$3", ts: 9 },
      ],
      { latest: { "@a:hs": "$3" } },
    );
    const placed = placeReceipts(room, events, "@me:hs", shown);
    expect(placed.get("$3")).toEqual([{ userId: "@a:hs", ts: 9 }]);
    expect(placed.has("$1")).toBe(false);
  });

  it("in a window back in history, places no one whose latest position is newer than it", () => {
    // Loaded: old messages. @a sent one and had a receipt here, but has since read far newer ones.
    const old = [ev("$old1", true, "@a:hs", 10), ev("$old2", true, "@b:hs", 20)];
    const room = fakeRoom([{ userId: "@a:hs", eventId: "$old2", ts: 25 }], { latest: { "@a:hs": "$new", "@b:hs": "$new" } });
    expect(placeReceipts(room, old, "@me:hs", shown).size).toBe(0);
  });

  it("counts sending a message as reading up to it, at the message's time", () => {
    const evs = [ev("$1", true, "@a:hs", 111), ev("$2")];
    // The SDK infers @a's position from their message.
    const placed = placeReceipts(fakeRoom([], { latest: { "@a:hs": "$1" } }), evs, "@me:hs", shown);
    expect(placed.get("$1")).toEqual([{ userId: "@a:hs", ts: 111 }]);
  });

  it("takes no one's reading from their own join, though the SDK counts it", () => {
    const evs = [ev("$1"), ev("$join", false, "@new:hs", 5, true)];
    const placed = placeReceipts(fakeRoom([], { latest: { "@new:hs": "$join" } }), evs, "@me:hs", shown);
    expect(placed.size).toBe(0);
  });

  it("but does from their reaction, which isn't shown, onto the message before it", () => {
    const evs = [ev("$1"), ev("$react", false, "@a:hs", 6)];
    const placed = placeReceipts(fakeRoom([], { latest: { "@a:hs": "$react" } }), evs, "@me:hs", shown);
    expect(placed.get("$1")).toEqual([{ userId: "@a:hs", ts: 6 }]);
  });

  it("falls back to a receipt seen here only when the SDK knows no position", () => {
    const placed = placeReceipts(fakeRoom([{ userId: "@a:hs", eventId: "$2", ts: 7 }], { latest: {} }), events, "@me:hs", shown);
    expect(placed.get("$2")).toEqual([{ userId: "@a:hs", ts: 7 }]);
  });

  it("reads each event's receipts once, however many people read it", () => {
    const many = Array.from({ length: 300 }, (_, k) => ({ userId: `@u${k}:hs`, eventId: "$3", ts: k + 1 }));
    const room = fakeRoom(many);
    const spy = vi.spyOn(room, "getReceiptsForEvent");
    const placed = placeReceipts(room, events, "@me:hs", shown);
    expect(placed.get("$3")).toHaveLength(300);
    expect(placed.get("$3")![0]).toEqual({ userId: "@u299:hs", ts: 300 });
    expect(spy).toHaveBeenCalledTimes(events.length);
  });

  it("ignores private receipts", () => {
    const placed = placeReceipts(fakeRoom([{ userId: "@a:hs", eventId: "$3", ts: 5, type: "m.read.private" }], { latest: {} }), events, "@me:hs", shown);
    expect(placed.size).toBe(0);
  });

  it("moves a receipt on something not shown back to the message before it", () => {
    const placed = placeReceipts(fakeRoom([{ userId: "@a:hs", eventId: "$edit", ts: 1 }, { userId: "@b:hs", eventId: "$reaction", ts: 2 }]), events, "@me:hs", shown);
    expect(placed.get("$3")).toEqual([{ userId: "@a:hs", ts: 1 }]);
    expect(placed.get("$2")).toEqual([{ userId: "@b:hs", ts: 2 }]);
  });

  it("places no one whose position is before anything shown, and gives no time a receipt lacks", () => {
    const placed = placeReceipts(
      fakeRoom([{ userId: "@a:hs", eventId: "$hidden", ts: 2 }, { userId: "@b:hs", eventId: "$1" }]),
      [ev("$hidden", false), ev("$1")],
      "@me:hs",
      shown,
    );
    expect([...placed.keys()]).toEqual(["$1"]);
    expect(placed.get("$1")).toEqual([{ userId: "@b:hs", ts: null }]);
  });
});

describe("the receipts version", () => {
  it("changes on a receipt in this room and on membership changes in it, not elsewhere", () => {
    const room = Object.assign(new EventEmitter(), { roomId: "!r" }) as unknown as Room & EventEmitter;
    const client = new EventEmitter() as unknown as MatrixClient & EventEmitter;
    const { result, unmount } = renderHook(() => useReceiptsVersion(client, room));
    const start = result.current;
    act(() => {
      room.emit("Room.receipt");
    });
    expect(result.current).toBe(start + 1);
    act(() => {
      client.emit("RoomMember.membership", {}, { roomId: "!other" });
    });
    expect(result.current).toBe(start + 1);
    act(() => {
      client.emit("RoomMember.membership", {}, { roomId: "!r" });
    });
    expect(result.current).toBe(start + 2);
    unmount();
    expect(room.listenerCount("Room.receipt")).toBe(0);
    expect(client.listenerCount("RoomMember.membership")).toBe(0);
  });
});
