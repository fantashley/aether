import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";

const plan = vi.hoisted(() => ({ rooms: [] as { roomId: string }[], subspaces: [] as { roomId: string }[] }));
const leaveSpace = vi.hoisted(() => vi.fn(async (..._: unknown[]) => ({ left: [] as string[], failed: [] as string[], spaceLeft: true })));
vi.mock("../matrix/spaces", () => ({ spaceLeavePlan: () => plan, leaveSpace }));
vi.mock("./Avatar", () => ({ RoomAvatar: () => null }));

const { SpaceRail } = await import("./SpaceRail");

afterEach(() => {
  cleanup();
  leaveSpace.mockReset().mockImplementation(async () => ({ left: [], failed: [], spaceLeft: true }));
  plan.rooms = [];
  plan.subspaces = [];
});

function show(current: string | null = "!work") {
  const onChoose = vi.fn();
  const client = {} as MatrixClient;
  const space = { roomId: "!work", name: "Work" } as unknown as Room;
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
