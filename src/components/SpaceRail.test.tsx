import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";

const plan = vi.hoisted(() => ({ rooms: [] as { roomId: string }[], subspaces: [] as { roomId: string }[] }));
const leaveSpace = vi.hoisted(() => vi.fn(async (..._: unknown[]) => ({ left: [] as string[], failed: [] as string[], spaceLeft: true })));
const may = vi.hoisted(() => ({ add: false, invite: false }));
const inviteToRoom = vi.hoisted(() => vi.fn(async (..._: unknown[]) => "@friend:hs"));
vi.mock("../matrix/members", async (actual) => ({ ...(await actual<object>()), inviteToRoom }));
const moveSpace = vi.hoisted(() => vi.fn(async (..._: unknown[]) => {}));
const addToSpace = vi.hoisted(() => vi.fn(async (..._: unknown[]) => {}));
const addable = vi.hoisted(() => ({ rooms: [] as { roomId: string; name: string }[] }));
vi.mock("../matrix/spaces", () => ({
  spaceLeavePlan: () => plan,
  leaveSpace,
  canAddToSpace: () => may.add,
  addableRooms: () => addable.rooms,
  addToSpace,
  moveSpace,
}));
vi.mock("./Avatar", () => ({ RoomAvatar: () => null }));
vi.mock("./RoomSettingsPanel", () => ({
  RoomSettingsPanel: ({ room, space }: { room: { roomId: string }; space?: boolean }) => (
    <div role="dialog" aria-label={space ? "Space settings" : "Room settings"} data-room={room.roomId} />
  ),
}));

const { SpaceRail } = await import("./SpaceRail");

afterEach(() => {
  cleanup();
  leaveSpace.mockReset().mockImplementation(async () => ({ left: [], failed: [], spaceLeft: true }));
  plan.rooms = [];
  plan.subspaces = [];
  may.add = false;
  may.invite = false;
  inviteToRoom.mockClear();
  addToSpace.mockReset().mockImplementation(async () => {});
  addable.rooms = [];
});

function show(current: string | null = "!work") {
  const onChoose = vi.fn();
  const client = { getUserId: () => "@me:hs", on: () => {}, off: () => {} } as unknown as MatrixClient;
  const space = { roomId: "!work", name: "Work", canInvite: () => may.invite, hasEncryptionStateEvent: () => false, currentState: { getStateEvents: () => null } } as unknown as Room;
  render(
    <ClientContext.Provider value={client}>
      <SpaceRail spaces={[{ space, name: "Work", unread: 0, highlight: 0 }]} current={current} homeUnread={0} homeHighlight={0} onChoose={onChoose} onCreateSpace={() => {}} />
    </ClientContext.Provider>,
  );
  const openLeave = () => {
    fireEvent.contextMenu(screen.getByRole("button", { name: "Work" }), { clientX: 30, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Leave space…" }));
  };
  return { onChoose, client, openLeave };
}

describe("leaving a space from the rail", () => {
  it("asks first, then leaves just the space and goes back to Home", async () => {
    const { onChoose, client, openLeave } = show();
    openLeave();
    expect(screen.getByRole("dialog", { name: "Leave Work?" })).toBeTruthy();
    // Nothing else to leave: no choice offered.
    expect(screen.queryByRole("checkbox")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Leave" })));
    expect(leaveSpace).toHaveBeenCalledWith(client, "!work", []);
    expect(onChoose).toHaveBeenCalledWith(null);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("can also leave its rooms, if you choose", async () => {
    plan.rooms = [{ roomId: "!a" }, { roomId: "!b" }];
    plan.subspaces = [{ roomId: "!s" }];
    const { client, openLeave } = show(null);
    openLeave();
    const box = screen.getByRole("checkbox", { name: /Also leave its 3 rooms/ });
    expect((box as HTMLInputElement).checked).toBe(false);
    fireEvent.click(box);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Leave" })));
    expect(leaveSpace).toHaveBeenCalledWith(client, "!work", ["!a", "!b", "!s"]);
  });

  it("when the space can't be left, says which rooms were, and offers only the rest of those agreed to", async () => {
    plan.rooms = [{ roomId: "!a" }, { roomId: "!b" }];
    const { client, openLeave, onChoose } = show();
    openLeave();
    fireEvent.click(screen.getByRole("checkbox"));
    leaveSpace.mockImplementationOnce(async () => {
      // !a is gone now; a new room has turned up meanwhile.
      plan.rooms = [{ roomId: "!b" }, { roomId: "!new" }];
      return { left: ["!a"], failed: [], spaceLeft: false };
    });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Leave" })));
    expect(screen.getByRole("alert").textContent).toBe("Couldn't leave the space. You've left 1 of its rooms. Try again.");
    expect(onChoose).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: /Also leave its room you're in/ })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Leave" })));
    expect(leaveSpace).toHaveBeenLastCalledWith(client, "!work", ["!b"]);
  });

  it("after a failure, never offers rooms already left, even before sync shows it, and says which couldn't be", async () => {
    plan.rooms = [{ roomId: "!a" }, { roomId: "!b" }, { roomId: "!c" }];
    const { client, openLeave } = show();
    openLeave();
    fireEvent.click(screen.getByRole("checkbox"));
    // The plan is unchanged (sync hasn't caught up).
    leaveSpace.mockResolvedValueOnce({ left: ["!a"], failed: ["!b"], spaceLeft: false });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Leave" })));
    expect(screen.getByRole("alert").textContent).toBe("Couldn't leave the space. You've left 1 of its rooms. Couldn't leave 1 of its rooms. Try again.");
    expect(screen.getByRole("checkbox", { name: /Also leave its 2 rooms/ })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Leave" })));
    expect(leaveSpace).toHaveBeenLastCalledWith(client, "!work", ["!b", "!c"]);
  });

  it("cancelling leaves nothing; a failure says so and lets you try again", async () => {
    const { openLeave, onChoose } = show();
    openLeave();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(leaveSpace).not.toHaveBeenCalled();
    openLeave();
    leaveSpace.mockResolvedValueOnce({ left: [], failed: [], spaceLeft: false });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Leave" })));
    expect(screen.getByRole("alert").textContent).toMatch(/Couldn't leave the space/);
    expect(onChoose).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Leave" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("opens its menu by press and hold too", () => {
    vi.useFakeTimers();
    try {
      show();
      const btn = screen.getByRole("button", { name: "Work" });
      fireEvent.pointerDown(btn, { pointerType: "touch", isPrimary: true, clientX: 20, clientY: 20 });
      act(() => vi.advanceTimersByTime(600));
      expect(screen.getByRole("menu", { name: "Work options" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("adding rooms to a space from the rail", () => {
  const menu = () => fireEvent.contextMenu(screen.getByRole("button", { name: "Work" }), { clientX: 30, clientY: 40 });

  it("isn't offered where you may not add rooms", () => {
    show();
    menu();
    expect(screen.queryByRole("menuitem", { name: "Add existing rooms…" })).toBeNull();
  });

  it("adds the rooms you tick, filtering by name, and closes", async () => {
    may.add = true;
    addable.rooms = [
      { roomId: "!a", name: "Alpha" },
      { roomId: "!b", name: "Beta" },
      { roomId: "!c", name: "Gamma" },
    ];
    show();
    menu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Add existing rooms…" }));
    fireEvent.click(screen.getByLabelText("Gamma"));
    fireEvent.change(screen.getByLabelText("Filter rooms"), { target: { value: "alp" } });
    expect(screen.queryByLabelText("Beta")).toBeNull();
    fireEvent.click(screen.getByLabelText("Alpha"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add 2 rooms" })));
    expect(addToSpace.mock.calls.map((c) => c.slice(1))).toEqual([
      ["!work", "!a"],
      ["!work", "!c"],
    ]);
    expect(screen.queryByRole("dialog", { name: "Add rooms to Work" })).toBeNull();
  });

  it("when some fail, keeps just those ticked and says so", async () => {
    may.add = true;
    addable.rooms = [
      { roomId: "!a", name: "Alpha" },
      { roomId: "!b", name: "Beta" },
    ];
    addToSpace.mockImplementation(async (_c, _s, id) => {
      if (id === "!b") throw new Error("no");
    });
    show();
    menu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Add existing rooms…" }));
    fireEvent.click(screen.getByLabelText("Alpha"));
    fireEvent.click(screen.getByLabelText("Beta"));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Add 2 rooms" })));
    expect(screen.getByRole("alert").textContent).toBe("Couldn't add Beta. They're still ticked: try again.");
    expect((screen.getByLabelText("Alpha") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("Beta") as HTMLInputElement).checked).toBe(true);
  });
});

describe("inviting people to a space from the rail", () => {
  const menu = () => fireEvent.contextMenu(screen.getByRole("button", { name: "Work" }), { clientX: 30, clientY: 40 });

  it("invites them to the space itself", async () => {
    may.invite = true;
    show();
    menu();
    fireEvent.click(screen.getByRole("menuitem", { name: "Invite people…" }));
    const dialog = screen.getByRole("dialog", { name: "Invite to Work" });
    expect(document.activeElement).toBe(dialog.querySelector("input"));
    fireEvent.change(dialog.querySelector("input")!, { target: { value: "@friend:hs" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Invite" })));
    expect((inviteToRoom.mock.calls[0][1] as Room).roomId).toBe("!work");
    expect(screen.getByRole("status").textContent).toBe("Invited @friend:hs.");
  });

  it("isn't offered where you may not invite", () => {
    show();
    menu();
    expect(screen.queryByRole("menuitem", { name: "Invite people…" })).toBeNull();
  });
});

describe("a space's settings from the rail", () => {
  it("opens the settings panel for the space, as a space", () => {
    show();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Work" }), { clientX: 30, clientY: 40 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Space settings" }));
    expect(screen.getByRole("dialog", { name: "Space settings" }).dataset.room).toBe("!work");
  });
});

describe("moving a space on the rail", () => {
  it("offers only the ways it can go, and moves it among the spaces as shown", async () => {
    show();
    fireEvent.contextMenu(screen.getByRole("button", { name: "Work" }), { clientX: 30, clientY: 40 });
    // The only space: nowhere to go.
    expect(screen.queryByRole("menuitem", { name: "Move up" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Move down" })).toBeNull();
    cleanup();
    const client = { getUserId: () => "@me:hs" } as unknown as MatrixClient;
    const make = (id: string, name: string) => ({ space: { roomId: id, name, canInvite: () => false } as unknown as Room, name, unread: 0, highlight: 0 });
    const spaces = [make("!a", "A"), make("!b", "B"), make("!c", "C")];
    render(
      <ClientContext.Provider value={client}>
        <SpaceRail spaces={spaces} current={null} homeUnread={0} homeHighlight={0} onChoose={() => {}} onCreateSpace={() => {}} />
      </ClientContext.Provider>,
    );
    fireEvent.contextMenu(screen.getByRole("button", { name: "B" }), { clientX: 30, clientY: 40 });
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Move up" })));
    expect(moveSpace.mock.calls[0].slice(1)).toEqual([spaces.map((s) => s.space), 1, 0]);
    fireEvent.contextMenu(screen.getByRole("button", { name: "C" }), { clientX: 30, clientY: 40 });
    expect(screen.queryByRole("menuitem", { name: "Move down" })).toBeNull();
  });
});

