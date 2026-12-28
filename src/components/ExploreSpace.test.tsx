import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { EventEmitter } from "events";
import { RoomEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { spaceDirectory } from "../matrix/spaces";
import { ExploreSpace } from "./ExploreSpace";

afterEach(cleanup);

const child = (id: string, via: unknown) => ({ type: "m.space.child", state_key: id, content: { via }, sender: "@a:hs", origin_server_ts: 0 });
const entry = (id: string, extra: Record<string, unknown> = {}) => ({
  room_id: id,
  name: id.slice(1),
  num_joined_members: 3,
  world_readable: false,
  guest_can_join: false,
  children_state: [],
  ...extra,
});
const PAGE1 = {
  rooms: [
    entry("!space", {
      room_type: "m.space",
      children_state: [child("!general", ["hs", "other.org"]), child("!sub", ["hs"]), child("!later", ["later.org"]), child("!gone", [])],
    }),
    entry("!general", { topic: "Say hi", canonical_alias: "#general:hs" }),
    // The space's link to !gone is removed (empty via); !sub's still stands.
    entry("!sub", { room_type: "m.space", children_state: [child("!deep", ["deep.org"]), child("!gone", ["sub.org"])] }),
    entry("!deep", { num_joined_members: 1 }),
  ],
  next_batch: "n1",
};
// !later's link came on page one; !twice comes twice in one page.
const PAGE2 = { rooms: [entry("!later"), entry("!general"), entry("!twice"), entry("!twice"), entry("!gone")] };

function setup(opts: { page?: object; memberships?: Record<string, string>; joined?: string[]; join?: (id: string) => Promise<unknown>; fail?: boolean } = {}) {
  const memberships = new Map(Object.entries(opts.memberships ?? {}));
  for (const id of opts.joined ?? []) memberships.set(id, "join");
  /** Your membership changes, as sync tells. */
  const become = (id: string, membership: string) => {
    memberships.set(id, membership);
    client.emit(RoomEvent.MyMembership, { roomId: id } as Room, membership);
  };
  const client = Object.assign(new EventEmitter(), {
    getRoomHierarchy: vi.fn(async (_id: string, _l: number, _d: unknown, _s: boolean, from?: string) => {
      if (opts.fail) throw new Error("no");
      return from === "n1" ? PAGE2 : (opts.page ?? PAGE1);
    }),
    getRoom: (id: string) => (memberships.has(id) ? { getMyMembership: () => memberships.get(id) } : null),
    joinRoom: vi.fn(async (id: string) => {
      await (opts.join?.(id) ?? Promise.resolve());
      memberships.set(id, "join");
    }),
    knockRoom: vi.fn(async (id: string) => ({ room_id: id })),
    mxcUrlToHttp: () => null,
  }) as unknown as MatrixClient;
  const space = { roomId: "!space", name: "Friends" } as Room;
  const onOpen = vi.fn();
  const onClose = vi.fn();
  render(
    <ClientContext.Provider value={client}>
      <ExploreSpace space={space} onOpen={onOpen} onClose={onClose} />
    </ClientContext.Provider>,
  );
  return { client, become, onOpen, onClose };
}
const row = (name: string) => screen.getByText(name, { selector: "strong, strong *" }).closest("li") as HTMLElement;

describe("a space's directory", () => {
  it("lists rooms and subspaces all levels down, without the space, with where to join each through", async () => {
    const client = { getRoomHierarchy: vi.fn(async () => PAGE1) } as unknown as MatrixClient;
    const { rooms, next } = await spaceDirectory(client, "!space", new Map());
    expect(rooms.map((r) => r.roomId)).toEqual(["!general", "!sub", "!deep"]);
    expect(rooms.map((r) => r.via)).toEqual([["hs", "other.org"], ["hs"], ["deep.org"]]);
    expect(rooms[1].isSpace).toBe(true);
    expect(rooms[0]).toMatchObject({ name: "general", topic: "Say hi", alias: "#general:hs", members: 3 });
    expect(next).toBe("n1");
  });
});

describe("exploring a space", () => {
  it("joins a room you're not in, through its servers, and then offers to open it", async () => {
    const { client, onOpen } = setup({ joined: ["!sub"] });
    await act(async () => {});
    expect(within(row("general")).getByText("Say hi")).toBeTruthy();
    expect(within(row("sub")).getByText("Joined")).toBeTruthy();
    await act(async () => fireEvent.click(within(row("general")).getByRole("button", { name: "Join general" })));
    expect(client.joinRoom).toHaveBeenCalledWith("!general", { viaServers: ["hs", "other.org"] });
    fireEvent.click(within(row("general")).getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith("!general");
  });

  it("says why a join failed, on that room", async () => {
    setup({ join: () => Promise.reject(Object.assign(new Error("no"), { errcode: "M_FORBIDDEN" })) });
    await act(async () => {});
    await act(async () => fireEvent.click(within(row("deep")).getByRole("button", { name: "Join deep" })));
    expect(within(row("deep")).getByRole("alert").textContent).toBe("This room didn't let you join.");
    expect(within(row("deep")).getByRole("button", { name: "Join deep" })).toBeTruthy();
  });

  it("asks to join a room that takes asking, but joins one that lets this space's members in", async () => {
    const page = {
      rooms: [
        entry("!space", { room_type: "m.space", children_state: [child("!vip", ["hs"]), child("!club", ["hs"])] }),
        entry("!vip", { join_rule: "knock" }),
        entry("!club", { join_rule: "knock_restricted" }),
        entry("!before", { join_rule: "knock" }),
      ],
    };
    const { client } = setup({ page, memberships: { "!before": "knock" } });
    await act(async () => {});
    expect(within(row("before")).getByRole("status").textContent).toBe("Asked to join"); // Asked earlier.
    await act(async () => fireEvent.click(within(row("vip")).getByRole("button", { name: "Ask to join vip" })));
    expect(client.knockRoom).toHaveBeenCalledWith("!vip", { viaServers: ["hs"] });
    expect(client.joinRoom).not.toHaveBeenCalled();
    expect(within(row("vip")).getByRole("status").textContent).toBe("Asked to join");
    await act(async () => fireEvent.click(within(row("club")).getByRole("button", { name: "Ask to join club" })));
    expect(client.joinRoom).toHaveBeenCalledWith("!club", { viaServers: ["hs"] });
    expect(client.knockRoom).toHaveBeenCalledOnce();
    expect(within(row("club")).getByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("lets you join a room you're invited to, whether before you asked or since, and ask again if turned down", async () => {
    const page = {
      rooms: [
        entry("!space", { room_type: "m.space", children_state: [child("!vip", ["hs"]), child("!club", ["hs"])] }),
        entry("!vip", { join_rule: "knock" }),
        entry("!club", { join_rule: "knock" }),
      ],
    };
    const { client, become } = setup({ page, memberships: { "!vip": "invite" } });
    await act(async () => {});
    await act(async () => fireEvent.click(within(row("vip")).getByRole("button", { name: "Join vip" })));
    expect(client.joinRoom).toHaveBeenCalledWith("!vip", { viaServers: ["hs"] });
    expect(client.knockRoom).not.toHaveBeenCalled();
    expect(within(row("vip")).getByRole("button", { name: "Open" })).toBeTruthy();
    const ask = () => act(async () => fireEvent.click(within(row("club")).getByRole("button", { name: "Ask to join club" })));
    await ask();
    await act(async () => become("!club", "knock"));
    expect(within(row("club")).getByRole("status").textContent).toBe("Asked to join");
    await act(async () => become("!club", "leave"));
    await ask();
    expect(client.knockRoom).toHaveBeenCalledTimes(2);
    await act(async () => become("!club", "invite"));
    await act(async () => fireEvent.click(within(row("club")).getByRole("button", { name: "Join club" })));
    expect(client.joinRoom).toHaveBeenLastCalledWith("!club", { viaServers: ["hs"] });
  });

  it("shows more on request, without repeating any", async () => {
    setup();
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show more" })));
    expect(screen.getAllByRole("listitem").map((li) => li.querySelector("strong")!.firstChild!.textContent)).toEqual(["general", "sub", "deep", "later", "twice", "gone"]);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("joins a room on a later page through the servers its parent listed on an earlier one", async () => {
    const { client } = setup();
    await act(async () => {});
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Show more" })));
    await act(async () => fireEvent.click(within(row("later")).getByRole("button", { name: "Join later" })));
    expect(client.joinRoom).toHaveBeenCalledWith("!later", { viaServers: ["later.org"] });
    // A removed link doesn't hide the route through another parent.
    await act(async () => fireEvent.click(within(row("gone")).getByRole("button", { name: "Join gone" })));
    expect(client.joinRoom).toHaveBeenCalledWith("!gone", { viaServers: ["sub.org"] });
  });

  it("starts afresh for another space, dropping the first one's late answer", async () => {
    const answers: Record<string, (page: unknown) => void> = {};
    const client = Object.assign(new EventEmitter(), {
      getRoomHierarchy: vi.fn((id: string) => new Promise((r) => (answers[id] = r))),
      getRoom: () => null,
      mxcUrlToHttp: () => null,
    }) as unknown as MatrixClient;
    const show = (space: Room) => (
      <ClientContext.Provider value={client}>
        <ExploreSpace space={space} onOpen={() => {}} onClose={() => {}} />
      </ClientContext.Provider>
    );
    const { rerender } = render(show({ roomId: "!space", name: "Friends" } as Room));
    // The first space's directory, shown.
    await act(async () => answers["!space"](PAGE1));
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    // Its next page is asked for, and still coming when...
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    // ...another space is chosen: the first one's rooms go at once.
    rerender(show({ roomId: "!work", name: "Work" } as Room));
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
    // And the first space's late answer to a second request (its next page, say) is dropped.
    const late = answers["!space"];
    await act(async () => answers["!work"]({ rooms: [entry("!work"), entry("!standup")] }));
    await act(async () => late(PAGE2));
    expect(screen.getByRole("heading").textContent).toBe("Rooms in Work");
    expect(screen.getAllByRole("listitem").map((li) => li.querySelector("strong")!.firstChild!.textContent)).toEqual(["standup"]);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("offers to try again when it can't load, and Escape closes it", async () => {
    const { onClose } = setup({ fail: true });
    await act(async () => {});
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load this space's rooms.");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
