import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { EventEmitter } from "events";
import { EventType, RoomStateEvent, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useRoomList } from "./hooks";

function fakeClient(rooms: Room[]) {
  const emitter = new EventEmitter();
  return Object.assign(emitter, {
    getVisibleRooms: () => rooms,
    getAccountData: () => undefined,
  }) as unknown as MatrixClient & EventEmitter;
}

const room = (id: string, membership = "join", space = false) =>
  ({
    roomId: id,
    tags: {},
    isSpaceRoom: () => space,
    getMyMembership: () => membership,
    getDMInviter: () => undefined,
    getUnreadNotificationCount: () => 0,
    getLastActiveTimestamp: () => 0,
  }) as unknown as Room;

const nextFrame = () => act(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));

describe("useRoomList", () => {
  it("refreshes when a space's children change by state alone", async () => {
    const client = fakeClient([room("!a")]);
    const { result } = renderHook(() => useRoomList(client));
    const before = result.current;
    act(() => {
      client.emit(RoomStateEvent.Events, { getType: () => EventType.SpaceChild } as unknown as MatrixEvent);
    });
    await nextFrame();
    expect(result.current).not.toBe(before);
    // Other state changes alone don't.
    const after = result.current;
    act(() => {
      client.emit(RoomStateEvent.Events, { getType: () => "m.room.topic" } as unknown as MatrixEvent);
    });
    await nextFrame();
    expect(result.current).toBe(after);
  });

  it("lists invitations to spaces, but not joined spaces", () => {
    const client = fakeClient([room("!joined", "join", true), room("!invited", "invite", true), room("!r")]);
    const { result } = renderHook(() => useRoomList(client));
    expect(result.current.map((r) => [r.room.roomId, r.group])).toEqual([
      ["!invited", "invites"],
      ["!r", "rooms"],
    ]);
  });
});
