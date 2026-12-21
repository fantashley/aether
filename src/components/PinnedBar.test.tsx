import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MatrixEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { EventEmitter } from "events";
import { ClientContext } from "../matrix/hooks";
import { PinnedBar } from "./PinnedBar";

afterEach(cleanup);

const msg = (id: string, body: string) =>
  new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body }, sender: "@a:hs", event_id: id, room_id: "!r", origin_server_ts: 1 });

function setup(ids: string[], fetchRoomEvent = vi.fn(async (_r: string, id: string) => ({ type: "m.room.message", content: { msgtype: "m.text", body: `fetched ${id}` }, sender: "@a:hs", event_id: id }))) {
  const known = new Map([["$1", msg("$1", "first")], ["$2", msg("$2", "second")], ["$3", msg("$3", "third")]]);
  const room = Object.assign(new EventEmitter(), { roomId: "!r", findEventById: (id: string) => known.get(id), getMember: () => ({ name: "Ann" }) }) as unknown as Room;
  let ignored: string[] = [];
  const client = Object.assign(new EventEmitter(), { fetchRoomEvent, decryptEventIfNeeded: vi.fn(), getIgnoredUsers: () => ignored }) as unknown as MatrixClient;
  const onJump = vi.fn();
  const ui = (list: string[]) => (
    <ClientContext.Provider value={client}>
      <PinnedBar room={room} ids={list} onJump={onJump} />
    </ClientContext.Provider>
  );
  const { rerender } = render(ui(ids));
  const ignore = (list: string[]) =>
    act(async () => {
      ignored = list;
      (client as unknown as EventEmitter).emit("accountData", { getType: () => "m.ignored_user_list" });
      await new Promise((r) => requestAnimationFrame(r));
    });
  return { onJump, fetchRoomEvent, room, rerender: (list: string[]) => rerender(ui(list)), ignore };
}

describe("the pinned bar", () => {
  it("shows nothing without pins", () => {
    setup([]);
    expect(screen.queryByRole("region", { name: "Pinned messages" })).toBeNull();
  });

  it("starts at the newest pin; choosing it jumps there and moves to the next older", () => {
    const { onJump } = setup(["$1", "$2", "$3"]);
    const current = () => screen.getByRole("button", { name: /^Pinned/ });
    expect(current().textContent).toContain("1 of 3");
    expect(current().textContent).toContain("third");
    fireEvent.click(current());
    expect(onJump).toHaveBeenLastCalledWith("$3");
    expect(current().textContent).toContain("second");
    fireEvent.click(current());
    fireEvent.click(current());
    expect(onJump).toHaveBeenLastCalledWith("$1");
    // Round again to the newest.
    expect(current().textContent).toContain("third");
  });

  it("lists them all, newest first, each jumping to its message", () => {
    const { onJump } = setup(["$1", "$2"]);
    fireEvent.click(screen.getByRole("button", { name: "All 2" }));
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([expect.stringContaining("second"), expect.stringContaining("first")]);
    fireEvent.click(items[1]);
    expect(onJump).toHaveBeenCalledWith("$1");
  });

  it("fetches a pin that isn't loaded, and says so when it can't be had", async () => {
    const fetchRoomEvent = vi.fn(async (_r: string, id: string) => {
      if (id === "$gone") throw new Error("404");
      return { type: "m.room.message", content: { msgtype: "m.text", body: "from the server" }, sender: "@a:hs", event_id: id };
    });
    setup(["$old"], fetchRoomEvent);
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("Loading");
    await act(async () => {});
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("from the server");
    cleanup();
    setup(["$gone"], fetchRoomEvent);
    await act(async () => {});
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("can't be shown");
  });
});

describe("keeping the pinned bar honest", () => {
  it("drops a fetched pin's text once it's deleted, even outside the loaded timeline", async () => {
    const { room } = setup(["$old"]);
    await act(async () => {});
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("fetched $old");
    act(() => {
      (room as unknown as EventEmitter).emit("Room.redaction", { getType: () => "m.room.redaction", getAssociatedId: () => "$old" });
    });
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("can't be shown");
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).not.toContain("fetched");
  });

  it("doesn't show a deleted pin's old text when cycling back to it", async () => {
    let calls = 0;
    const fetchRoomEvent = vi.fn((_r: string, id: string) => {
      calls += 1;
      // The second fetch never answers.
      if (calls > 1) return new Promise<never>(() => {});
      return Promise.resolve({ type: "m.room.message", content: { msgtype: "m.text", body: "secret A" }, sender: "@a:hs", event_id: id });
    });
    const { room } = setup(["$1", "$A"], fetchRoomEvent);
    await act(async () => {});
    const current = () => screen.getByRole("button", { name: /^Pinned/ });
    expect(current().textContent).toContain("secret A");
    fireEvent.click(current());
    expect(current().textContent).toContain("first");
    act(() => {
      (room as unknown as EventEmitter).emit("Room.redaction", { getType: () => "m.room.redaction", getAssociatedId: () => "$A" });
    });
    fireEvent.click(current());
    expect(current().textContent).not.toContain("secret A");
  });

  it("hides a pin from someone you've ignored", async () => {
    const t = setup(["$1"]);
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("first");
    await t.ignore(["@a:hs"]);
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("someone you've ignored");
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).not.toContain("first");
  });

  it("shows a new pin straight away, even after cycling back", () => {
    const t = setup(["$1", "$2"]);
    fireEvent.click(screen.getByRole("button", { name: /^Pinned/ }));
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("first");
    t.rerender(["$1", "$2", "$3"]);
    expect(screen.getByRole("button", { name: /^Pinned/ }).textContent).toContain("third");
  });
});

