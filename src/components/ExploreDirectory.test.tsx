import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { ExploreDirectory, SEARCH_DELAY_MS } from "./ExploreDirectory";

vi.mock("./Avatar", () => ({ Avatar: () => null }));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

type Page = { chunk: unknown[]; next_batch?: string };
function setup(answer: (req: { since?: string; filter: { generic_search_term?: string } }) => Promise<Page>) {
  const memberships = new Map<string, string>();
  const client = Object.assign(new EventEmitter(), {
    publicRooms: vi.fn(answer),
    getDomain: () => "hs",
    getRoom: (id: string) => (memberships.has(id) ? { getMyMembership: () => memberships.get(id) } : null),
    joinRoom: vi.fn(async (id: string) => {
      memberships.set(id, "join");
      return {};
    }),
    knockRoom: vi.fn(async (id: string) => ({ room_id: id })),
  });
  const onOpen = vi.fn();
  const onClose = vi.fn();
  render(
    <ClientContext.Provider value={client as unknown as MatrixClient}>
      <ExploreDirectory onOpen={onOpen} onClose={onClose} />
    </ClientContext.Provider>,
  );
  return { client, memberships, onOpen, onClose };
}

const settle = () => act(async () => {});
const names = () => [...document.querySelectorAll(".explore-info strong")].map((e) => e.textContent);
const room = (id: string, extra: Record<string, unknown> = {}) => ({ room_id: id, name: id.slice(1), num_joined_members: 3, ...extra });

describe("exploring public rooms", () => {
  it("lists the server's public rooms at once, focused on the search box", async () => {
    setup(async () => ({ chunk: [room("!lobby"), room("!help")] }));
    await settle();
    expect(names()).toEqual(["lobby", "help"]);
    expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Search public rooms" }));
  });

  it("searches once typing pauses, and only the latest search's answer shows", async () => {
    const pending: Record<string, (p: Page) => void> = {};
    const { client } = setup((req) => new Promise((resolve) => (pending[req.filter.generic_search_term ?? ""] = resolve)));
    pending[""]({ chunk: [room("!all")] });
    await settle();
    const box = screen.getByRole("searchbox");
    fireEvent.change(box, { target: { value: "c" } });
    fireEvent.change(box, { target: { value: "ca" } });
    await act(async () => vi.advanceTimersByTime(SEARCH_DELAY_MS - 1));
    expect(client.publicRooms).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTime(1));
    expect(client.publicRooms).toHaveBeenCalledTimes(2);
    fireEvent.change(box, { target: { value: "cats" } });
    await act(async () => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    pending["cats"]({ chunk: [room("!cats")] });
    await settle();
    // The older search answering late changes nothing.
    pending["ca"]({ chunk: [room("!cabbage")] });
    await settle();
    expect(names()).toEqual(["cats"]);
  });

  it("shows more from where the page left off", async () => {
    const { client } = setup(async (req) => (req.since ? { chunk: [room("!two")] } : { chunk: [room("!one")], next_batch: "p2" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await settle();
    expect(client.publicRooms).toHaveBeenLastCalledWith(expect.objectContaining({ since: "p2" }));
    expect(names()).toEqual(["one", "two"]);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("joins a room, then offers to open it", async () => {
    const { client, onOpen } = setup(async () => ({ chunk: [room("!lobby", { canonical_alias: "#lobby:other" })] }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Join lobby" }));
    await settle();
    expect(client.joinRoom).toHaveBeenCalledWith("!lobby", { viaServers: ["other", "hs"] });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(onOpen).toHaveBeenCalledWith("!lobby");
  });

  it("asks to join a room that takes asking, then says so", async () => {
    const { client } = setup(async () => ({ chunk: [room("!vip", { join_rule: "knock" })] }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Ask to join vip" }));
    await settle();
    expect(client.knockRoom).toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe("Asked to join");
  });

  it("joins a room you're invited to, though it takes asking", async () => {
    const { client, memberships } = setup(async () => ({ chunk: [room("!vip", { join_rule: "knock" })] }));
    memberships.set("!vip", "invite");
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Join vip" }));
    await settle();
    expect(client.joinRoom).toHaveBeenCalledOnce();
    expect(client.knockRoom).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
  });

  it("says when joining is refused", async () => {
    const { client } = setup(async () => ({ chunk: [room("!no")] }));
    client.joinRoom.mockRejectedValueOnce(Object.assign(new Error("no"), { errcode: "M_FORBIDDEN" }));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Join no" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toBe("This room didn't let you join.");
  });

  it("says when nothing matches, and when loading fails, with a way to try again", async () => {
    let fail = true;
    setup(async () => {
      if (fail) throw new Error("down");
      return { chunk: [] };
    });
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load public rooms.");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.getByText("Your server lists no public rooms.")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "zzz" } });
    await act(async () => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    await settle();
    expect(screen.getByText("No public rooms match that.")).toBeTruthy();
  });

  it("a new search that fails drops the old results, and Try again repeats that search from its start", async () => {
    let failCats = true;
    const { client } = setup(async (req) => {
      const term = req.filter.generic_search_term ?? "";
      if (term === "cats") {
        if (failCats) throw new Error("down");
        return { chunk: [room("!cats")] };
      }
      return req.since ? { chunk: [room("!two")] } : { chunk: [room("!one")], next_batch: "p2" };
    });
    await settle();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "cats" } });
    await act(async () => vi.advanceTimersByTime(SEARCH_DELAY_MS));
    await settle();
    expect(names()).toEqual([]);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    failCats = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(client.publicRooms).toHaveBeenLastCalledWith(expect.objectContaining({ since: undefined, filter: { generic_search_term: "cats" } }));
    expect(names()).toEqual(["cats"]);
  });

  it("a page that fails keeps what's shown, and Try again asks for that page again", async () => {
    let failPage = true;
    const { client } = setup(async (req) => {
      if (req.since) {
        if (failPage) throw new Error("down");
        return { chunk: [room("!two")] };
      }
      return { chunk: [room("!one")], next_batch: "p2" };
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await settle();
    expect(names()).toEqual(["one"]);
    failPage = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await settle();
    expect(client.publicRooms).toHaveBeenLastCalledWith(expect.objectContaining({ since: "p2" }));
    expect(names()).toEqual(["one", "two"]);
  });

  it("closes on Escape", async () => {
    const { onClose } = setup(async () => ({ chunk: [] }));
    await settle();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
