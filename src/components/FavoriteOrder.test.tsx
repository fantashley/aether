import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import type { MatrixClient, Room } from "matrix-js-sdk";
import { ClientContext, type RoomSummary } from "../matrix/hooks";
import { FAVORITE, clearPendingFavoriteOrders } from "../matrix/roomActions";
import { RoomSection } from "./Sidebar";

vi.mock("./Avatar", () => ({ Avatar: () => null, RoomAvatar: () => null }));
vi.mock("../matrix/roomName", () => ({
  roomDisplayName: (_c: unknown, room: { name: string }) => room.name,
  useRoomNames: () => 0,
}));

afterEach(() => {
  cleanup();
  clearPendingFavoriteOrders();
});

function fav(id: string, order?: number): RoomSummary {
  const room = {
    roomId: id,
    name: id.slice(1),
    tags: { [FAVORITE]: order === undefined ? {} : { order } },
    getMyMembership: () => "join",
    getLiveTimeline: () => ({ getEvents: () => [] }),
  } as unknown as Room;
  return { room, group: "favorites", unread: 0, highlight: 0, marked: false };
}

function setup(props: { filtering?: boolean; sort?: "manual" } = {}) {
  const tags = new Map<string, Record<string, object>>();
  const client = {
    getRoomTags: vi.fn(async (id: string) => ({ tags: tags.get(id) ?? { [FAVORITE]: {} } })),
    setRoomTag: vi.fn(async (id: string, tag: string, meta: object) => (tags.set(id, { [tag]: meta }), {})),
    getRoomPushRule: () => undefined,
  } as unknown as MatrixClient & { setRoomTag: ReturnType<typeof vi.fn> };
  const onChange = vi.fn();
  render(
    <ClientContext.Provider value={client}>
      <RoomSection
        group="favorites"
        items={[fav("!a", 0.2), fav("!b", 0.4), fav("!c", 0.6)]}
        pref={{ sort: props.sort }}
        filtering={!!props.filtering}
        onChange={onChange}
        selectedId={null}
        onSelect={() => {}}
      />
    </ClientContext.Provider>,
  );
  return { client, onChange };
}
const row = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });
const settle = () => act(async () => {});

describe("putting favorites in your own order", () => {
  it("offers Sort in your order, for Favorites", () => {
    const { onChange } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Favorites options" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Sort in your order/ }));
    expect(onChange).toHaveBeenCalledWith({ sort: "manual" });
  });

  it("moves a room from its menu, switching to your order", async () => {
    const { client, onChange } = setup();
    fireEvent.contextMenu(row("a"), { clientX: 10, clientY: 10 });
    expect(screen.queryByRole("menuitem", { name: "Move up" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }));
    await settle();
    expect(onChange).toHaveBeenCalledWith({ sort: "manual" });
    expect(client.setRoomTag).toHaveBeenCalledWith("!a", FAVORITE, { order: 0.5 });
  });

  it("moves with Alt+Up, staying in your order", async () => {
    const { client, onChange } = setup({ sort: "manual" });
    fireEvent.keyDown(row("c"), { key: "ArrowUp", altKey: true });
    await settle();
    expect(onChange).not.toHaveBeenCalled();
    expect(client.setRoomTag).toHaveBeenCalledWith("!c", FAVORITE, { order: 0.30000000000000004 });
    fireEvent.keyDown(row("a"), { key: "ArrowUp", altKey: true });
    fireEvent.keyDown(row("b"), { key: "ArrowUp" });
    await settle();
    expect(client.setRoomTag).toHaveBeenCalledTimes(1);
  });

  it("moves by dragging, marking where it will land", async () => {
    const { client } = setup({ sort: "manual" });
    const li = (name: string) => row(name).closest("li")!;
    const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    vi.spyOn(li("a"), "getBoundingClientRect").mockReturnValue({ top: 0, height: 40 } as DOMRect);
    fireEvent.dragStart(li("c"), { dataTransfer });
    // The upper half of the first row: before it.
    // (jsdom has no DragEvent, so the pointer's position is set by hand.)
    const over = createEvent.dragOver(li("a"), { dataTransfer });
    Object.defineProperty(over, "clientY", { value: 10 });
    fireEvent(li("a"), over);
    expect(li("a").className).toContain("drop-before");
    expect(li("c").className).toContain("dragging");
    fireEvent.drop(li("a"), { dataTransfer });
    await settle();
    expect(client.setRoomTag).toHaveBeenCalledWith("!c", FAVORITE, { order: 0.1 });
    expect(li("a").className).not.toContain("drop-before");
  });

  it("drops a room dragged down into the place shown", async () => {
    const { client } = setup({ sort: "manual" });
    const li = (name: string) => row(name).closest("li")!;
    const dataTransfer = { setData: vi.fn(), effectAllowed: "", dropEffect: "" };
    vi.spyOn(li("b"), "getBoundingClientRect").mockReturnValue({ top: 40, height: 40 } as DOMRect);
    fireEvent.dragStart(li("a"), { dataTransfer });
    // The lower half of b: after it, so between b and c.
    const over = createEvent.dragOver(li("b"), { dataTransfer });
    Object.defineProperty(over, "clientY", { value: 70 });
    fireEvent(li("b"), over);
    expect(li("c").className).toContain("drop-before");
    fireEvent.drop(li("b"), { dataTransfer });
    await settle();
    expect(client.setRoomTag).toHaveBeenCalledWith("!a", FAVORITE, { order: 0.5 });
  });

  it("doesn't arrange rooms while filtering", () => {
    setup({ filtering: true });
    expect(row("a").closest("li")!.getAttribute("draggable")).toBeNull();
    fireEvent.contextMenu(row("a"), { clientX: 10, clientY: 10 });
    expect(screen.queryByRole("menuitem", { name: "Move down" })).toBeNull();
  });
});
