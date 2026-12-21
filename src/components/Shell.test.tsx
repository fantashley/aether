import { beforeEach, describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { useSelection } from "./Shell";

let membership = "invite";
const space = { roomId: "!space", isSpaceRoom: () => true, getMyMembership: () => membership } as unknown as Room;
const client = { getRoom: (id: string) => (id === "!space" ? space : null) } as unknown as MatrixClient;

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

  it("never restores a joined space as the open conversation", () => {
    membership = "join";
    localStorage.setItem("aether.lastRoom", "!space");
    const { result } = renderHook(() => useSelection(client));
    expect(result.current.room).toBeNull();
    expect(localStorage.getItem("aether.lastRoom")).toBeNull();
  });
});
