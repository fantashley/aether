import { beforeEach, describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { useSelection } from "./Shell";

let membership = "invite";
const noState = { getStateEvents: () => [] };
const space = { roomId: "!space", name: "S", isSpaceRoom: () => true, getMyMembership: () => membership, currentState: noState, getAccountData: () => undefined } as unknown as Room;
// A joined top-level space whose child is "!nested".
const parent = {
  roomId: "!parent",
  name: "P",
  isSpaceRoom: () => true,
  getMyMembership: () => "join",
  getAccountData: () => undefined,
  currentState: { getStateEvents: () => [{ getStateKey: () => "!nested", getContent: () => ({ via: ["hs"] }) }] },
} as unknown as Room;
const nested = { ...space, roomId: "!nested", name: "N" } as unknown as Room;
const rooms = () => [space, parent, nested];
const client = {
  getRoom: (id: string) => rooms().find((r) => r.roomId === id) ?? null,
  getVisibleRooms: () => rooms(),
} as unknown as MatrixClient;

beforeEach(() => {
  localStorage.clear();
  membership = "invite";
});

describe("useSelection", () => {
  it("shows a space's invitation, and once it's joined, switches the rail to it instead", () => {
    localStorage.setItem("aether.lastRoom", "!space");
    const { result, rerender } = renderHook(() => useSelection(client));
    expect(result.current.room).toBe(space);
    membership = "join";
    rerender();
    expect(result.current.room).toBeNull();
    expect(result.current.roomId).toBeNull();
    expect(result.current.space).toBe("!space");
    expect(localStorage.getItem("aether.lastRoom")).toBeNull();
    expect(localStorage.getItem("aether.space")).toBe("!space");
  });

  it("after joining a nested space, chooses the rail's space that holds it", () => {
    localStorage.setItem("aether.lastRoom", "!nested");
    const { result, rerender } = renderHook(() => useSelection(client));
    membership = "join";
    rerender();
    expect(result.current.space).toBe("!parent");
    expect(localStorage.getItem("aether.space")).toBe("!parent");
  });

  it("never restores a joined space as the open conversation", () => {
    membership = "join";
    localStorage.setItem("aether.lastRoom", "!space");
    const { result } = renderHook(() => useSelection(client));
    expect(result.current.room).toBeNull();
    expect(localStorage.getItem("aether.lastRoom")).toBeNull();
  });
});
