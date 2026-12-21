import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";

vi.mock("./Avatar", () => ({ RoomAvatar: () => null }));
vi.mock("../matrix/roomName", () => ({ roomDisplayName: (_c: unknown, r: Room) => r.name }));
const forwardTo = vi.hoisted(() => vi.fn(async (..._: unknown[]) => {}));
vi.mock("../matrix/forward", () => ({
  forwardTargets: () => [{ roomId: "!a", name: "Alpha" }, { roomId: "!b", name: "Beta" }] as unknown as Room[],
  forwardTo,
}));
import { ForwardDialog } from "./ForwardDialog";

afterEach(() => {
  cleanup();
  forwardTo.mockReset();
});

const event = {} as MatrixEvent;
function show(onClose = () => {}) {
  render(
    <ClientContext.Provider value={{} as MatrixClient}>
      <ForwardDialog event={event} onClose={onClose} />
    </ClientContext.Provider>,
  );
}

describe("ForwardDialog", () => {
  it("filters rooms and sends to each one picked, once", async () => {
    show();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search rooms and people" }), { target: { value: "bet" } });
    expect(screen.queryByRole("button", { name: "Send to Alpha" })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send to Beta" })));
    expect(forwardTo).toHaveBeenCalledWith(expect.anything(), "!b", event);
    const sent = screen.getByRole("button", { name: "Sent to Beta" });
    expect(sent).toHaveProperty("disabled", true);
  });

  it("says when a send fails and lets you try again", async () => {
    forwardTo.mockRejectedValueOnce(new Error("no"));
    show();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send to Alpha" })));
    expect(screen.getByRole("alert").textContent).toContain("Couldn't send");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send to Alpha" })));
    expect(forwardTo).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: "Sent to Alpha" })).toBeTruthy();
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    show(onClose);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
