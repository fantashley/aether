import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { EventEmitter } from "events";
import type { MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import { trackFreshness } from "./freshness";
import { countTo, readMarks, useUnreadLine } from "./unreadLine";

const ME = "@me:hs";
const ev = (id: string, more: { sender?: string; ts?: number; local?: number; threadRootId?: string } = {}) =>
  ({ getId: () => id, getTs: () => more.ts ?? 0, getSender: () => more.sender ?? "@a:hs", localTimestamp: more.local ?? 0, threadRootId: more.threadRootId, status: null }) as unknown as MatrixEvent;
const isNews = (e: MatrixEvent) => e.getSender() !== ME;

type Receipt = { eventId: string; data: { ts: number } } | null;
const at = (eventId: string, ts = 1): Receipt => ({ eventId, data: { ts } });
/** A room holding `ids`, with your receipts: what the server has, and what was sent from here on top. */
function setup(ids: string[], receipt: Receipt, elsewhere: MatrixEvent[] = []) {
  const s = { events: ids.map((id) => ev(id)), server: receipt, local: null as Receipt, hidden: null as Receipt, focused: true };
  const room = {
    roomId: "!r",
    getLiveTimeline: () => ({ getEvents: () => s.events }),
    getReadReceiptForUserId: (_: string, confirmed: boolean, type: string) => (type === "m.read" ? (confirmed ? s.server : s.local ?? s.server) : s.hidden),
    findEventById: (id: string) => [...s.events, ...elsewhere].find((e) => e.getId() === id),
    compareEventOrdering: (a: string, b: string) => {
      const [x, y] = [a, b].map((id) => [...elsewhere, ...s.events].findIndex((e) => e.getId() === id));
      return x < 0 || y < 0 ? null : Math.sign(x - y);
    },
  } as unknown as Room;
  const client = Object.assign(new EventEmitter(), { getUserId: () => ME }) as unknown as MatrixClient;
  vi.spyOn(document, "hasFocus").mockImplementation(() => s.focused);
  const open = (view: () => MatrixEvent[] = () => s.events) => renderHook(() => useUnreadLine(client, room, [...view()], isNews));
  const sync = () => act(async () => void (client as unknown as EventEmitter).emit("sync", "SYNCING", null, {}));
  const leave = () => act(() => ((s.focused = false), void window.dispatchEvent(new Event("blur"))));
  const back = () => act(() => ((s.focused = true), void window.dispatchEvent(new Event("focus"))));
  return { s, room, client, open, sync, leave, back };
}

beforeEach(() => void vi.spyOn(Date, "now").mockReturnValue(1000));
afterEach(() => void vi.restoreAllMocks());

describe("the unread line, on opening a room", () => {
  it("is above the first message from someone else since where you'd read to, whatever the clocks say", () => {
    const t = setup(["$1", "$2"], at("$1"));
    t.s.events = [ev("$1"), ev("$mine", { sender: ME }), ev("$2", { ts: 9e15, local: 9e15 })];
    expect(t.open().result.current.lineId).toBe("$2");
  });

  it("isn't there if all was read, nor for what comes in while you're looking", async () => {
    const t = setup(["$1"], at("$1"));
    const r = t.open();
    t.s.events = [...t.s.events, ev("$2")];
    await t.sync();
    r.rerender();
    expect(r.result.current.lineId).toBeNull();
  });

  it("is found once where you'd read to is loaded, into the same timeline", () => {
    const t = setup(["$3", "$4"], at("$1"));
    const r = t.open();
    expect(r.result.current.lineId).toBeNull();
    t.s.events = [ev("$1"), ev("$2"), ...t.s.events];
    r.rerender();
    expect(r.result.current.lineId).toBe("$2");
  });

  it("goes by the further receipt, even if it was sent earlier", () => {
    const t = setup(["$1", "$2", "$3"], at("$1", 9));
    t.s.hidden = at("$2", 2);
    expect(t.open().result.current.lineId).toBe("$3");
  });

  it("isn't in history that ends before where you'd read to", () => {
    const t = setup(["$a", "$b", "$c", "$d"], at("$a"));
    t.s.hidden = at("$c");
    let view = t.s.events;
    const r = t.open(() => view);
    expect(r.result.current.lineId).toBe("$d");
    view = t.s.events.slice(0, 2);
    r.rerender();
    expect(r.result.current.lineId).toBeNull();
    // Nor if the newest message then has a thread on it.
    Object.assign(t.s.events[3], { threadRootId: "$d" });
    r.rerender();
    expect(r.result.current.lineId).toBeNull();
  });

  it("is in history that has where you'd read to, though not all that was unread", () => {
    const t = setup(["$old", "$a", "$b", "$c", "$d"], at("$a"));
    t.s.hidden = at("$old");
    const r = t.open(() => t.s.events.slice(1, 3));
    expect(r.result.current.lineId).toBe("$b");
  });

  it("moves on to the next one unread then, if that turns out not to be shown", () => {
    const t = setup(["$1", "$vote", "$text"], at("$1"));
    const hidden = new Set<string>();
    const r = renderHook(() => useUnreadLine(t.client, t.room, [...t.s.events], (e) => isNews(e) && !hidden.has(e.getId()!)));
    expect(r.result.current.lineId).toBe("$vote");
    hidden.add("$vote");
    r.rerender();
    expect(r.result.current.lineId).toBe("$text");
  });
});

describe("the unread line, on catching up", () => {
  it("counts all that came in by then as unread, though a receipt for some was sent from here", async () => {
    const t = setup(["$a", "$b"], at("$a"));
    const stop = trackFreshness(t.client);
    const r = t.open();
    r.result.current.onSent("$b");
    t.s.local = t.s.server = at("$b", 2);
    t.s.events = [...t.s.events, ev("$c")];
    await t.sync();
    expect(r.result.current.lineId).toBe("$b");
    stop();
  });

  it("goes by where you'd read to on another device", async () => {
    const t = setup(["$a", "$b"], at("$a"));
    const stop = trackFreshness(t.client);
    const r = t.open();
    t.s.server = at("$b", 2);
    t.s.events = [...t.s.events, ev("$c")];
    await t.sync();
    expect(r.result.current.lineId).toBe("$c");
    stop();
  });

  it("does so too when a receipt sent from here is further", async () => {
    const t = setup(["$a", "$b", "$c", "$d"], at("$a"));
    const stop = trackFreshness(t.client);
    const r = t.open();
    r.result.current.onSent("$d");
    t.s.local = t.s.server = at("$d", 2);
    t.s.hidden = at("$c", 1);
    await t.sync();
    expect(r.result.current.lineId).toBe("$d");
    stop();
  });

  it("does so even when a receipt sent from here is at the same message", async () => {
    const t = setup(["$a", "$b"], at("$a"));
    const stop = trackFreshness(t.client);
    const r = t.open();
    r.result.current.onSent("$b");
    t.s.local = t.s.server = at("$b", 2);
    t.s.hidden = at("$b", 1);
    await t.sync();
    expect(r.result.current.lineId).toBeNull();
    stop();
  });
});

describe("the unread line, on coming back to the window", () => {
  it("moves to the first message that came in meanwhile, and stays on coming back to nothing new", () => {
    const t = setup(["$1"], at("$1"));
    const r = t.open();
    // Came in while reading further up: not read, but not from while away.
    t.s.events = [...t.s.events, ev("$reading")];
    t.leave();
    t.s.events = [...t.s.events, ev("$away")];
    t.back();
    expect(r.result.current.lineId).toBe("$away");
    t.leave();
    t.back();
    expect(r.result.current.lineId).toBe("$away");
  });

  it("stays if what came in was read on another device", () => {
    const t = setup(["$1", "$2"], at("$1"));
    const r = t.open();
    t.leave();
    t.s.events = [...t.s.events, ev("$3")];
    t.s.server = at("$3");
    t.back();
    expect(r.result.current.lineId).toBe("$2");
  });

  it("goes by where you'd read to if a gap took away what was newest on leaving", () => {
    const t = setup(["$1", "$2"], at("$2"));
    const r = t.open();
    t.leave();
    t.s.events = [ev("$8"), ev("$9")];
    t.s.server = at("$8");
    t.back();
    expect(r.result.current.lineId).toBe("$9");
  });

  it("moves to what a device that slept is told of only now, not to what's sent since", async () => {
    const t = setup(["$1"], at("$1"));
    const r = t.open();
    t.leave();
    t.back();
    // Something in another room first.
    await t.sync();
    // In whatever order.
    t.s.events = [...t.s.events, ev("$sooner", { local: 1050 })];
    await t.sync();
    expect(r.result.current.lineId).toBeNull();
    t.s.events = [...t.s.events, ev("$slept", { local: 900 }), ev("$since", { local: 1100 })];
    await t.sync();
    expect(r.result.current.lineId).toBe("$slept");
    t.leave();
    t.back();
    t.s.events = [...t.s.events, ev("$later", { local: 1100 })];
    await t.sync();
    expect(r.result.current.lineId).toBe("$slept");
  });
});

describe("where you've read to", () => {
  it("is by both receipts, less any sent from here", () => {
    const t = setup(["$a", "$b"], at("$a", 9));
    t.s.hidden = at("$b", 2);
    expect(readMarks(t.room, ME)).toEqual(["$a", "$b"]);
    expect(readMarks(t.room, ME, true, new Set(["$a"]))).toEqual(["$b"]);
    t.s.server = t.s.hidden = null;
    expect(readMarks(t.room, ME)).toEqual([]);
  });

  it("is found among the room's messages by time if it's a reply in a thread", () => {
    const events = [ev("$1", { ts: 1 }), ev("$2", { ts: 2 }), ev("$4", { ts: 4 })];
    const t = (ts: number) => setup([], null, [ev("$reply", { ts, threadRootId: "$1" })]).room;
    expect(countTo(t(3), events, "$reply")).toBe(2);
    expect(countTo(t(5), events, "$reply")).toBe(3);
    // There may be earlier ones than these.
    expect(countTo(t(0), events, "$reply")).toBe(0);
    expect(countTo(t(3), events, "$2")).toBe(2);
    expect(countTo(t(3), events, "$gone")).toBe(0);
    // A message with a thread on it isn't a reply.
    expect(countTo(setup([], null, [ev("$root", { ts: 3, threadRootId: "$root" })]).room, events, "$root")).toBe(0);
  });
});
