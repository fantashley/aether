import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext, type RoomSummary } from "../matrix/hooks";
import { CurrentSpace, RoomSection } from "./Sidebar";

vi.mock("./Avatar", () => ({ Avatar: () => null, RoomAvatar: () => null }));
vi.mock("../matrix/roomName", () => ({
  roomDisplayName: (_c: unknown, room: { name: string }) => room.name,
  useRoomNames: () => 0,
}));

afterEach(cleanup);

function summary(id: string): RoomSummary {
  const room = {
    roomId: id,
    name: id.slice(1),
    tags: {},
    getMyMembership: () => "join",
    getLiveTimeline: () => ({ getEvents: () => [] }),
  } as unknown as Room;
  return { room, group: "rooms", unread: 0, highlight: 0, marked: false };
}

function setup(opts: { space?: boolean; mayEdit?: boolean; fail?: boolean } = {}) {
  const client = {
    getUserId: () => "@me:hs",
    getRoomPushRule: () => undefined,
    sendStateEvent: vi.fn(async () => {
      if (opts.fail) throw new Error("no");
      return {};
    }),
  } as unknown as MatrixClient & { sendStateEvent: ReturnType<typeof vi.fn> };
  // !direct is the space's own; !nested is in a subspace.
  const space = opts.space
    ? ({
        roomId: "!work",
        name: "Work",
        currentState: {
          maySendStateEvent: () => opts.mayEdit ?? true,
          getStateEvents: () => [{ getStateKey: () => "!direct", getContent: () => ({ via: ["hs"] }) }],
        },
      } as unknown as Room)
    : null;
  render(
    <ClientContext.Provider value={client}>
      <CurrentSpace.Provider value={space}>
        <RoomSection group="rooms" items={[summary("!direct"), summary("!nested")]} pref={{}} filtering={false} onChange={() => {}} selectedId={null} onSelect={() => {}} />
      </CurrentSpace.Provider>
    </ClientContext.Provider>,
  );
  return { client };
}
const menu = (name: string) => fireEvent.contextMenu(screen.getByRole("button", { name: new RegExp(`^${name}`) }), { clientX: 10, clientY: 10 });

describe("removing a room from the chosen space", () => {
  it("empties its link, from the room's menu", async () => {
    const { client } = setup({ space: true });
    menu("direct");
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Remove from space “Work”" })));
    expect(client.sendStateEvent).toHaveBeenCalledWith("!work", "m.space.child", {}, "!direct");
  });

  it("isn't offered for a room in a subspace, where you may not edit the space, or under Home", () => {
    setup({ space: true });
    menu("nested");
    expect(screen.queryByRole("menuitem", { name: /Remove from/ })).toBeNull();
    cleanup();
    setup({ space: true, mayEdit: false });
    menu("direct");
    expect(screen.queryByRole("menuitem", { name: /Remove from/ })).toBeNull();
    cleanup();
    setup();
    menu("direct");
    expect(screen.queryByRole("menuitem", { name: /Remove from/ })).toBeNull();
  });

  it("says so when it can't", async () => {
    setup({ space: true, fail: true });
    menu("direct");
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Remove from space “Work”" })));
    expect(screen.getByText("Couldn't remove it from Work. Try again.")).toBeTruthy();
  });
});
