import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import type { MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";
import { trackFreshness } from "../matrix/freshness";
import { NavigateContext, type Target } from "./navigate";

// The room view's children aren't under test: messages are bare rows.
vi.mock("./Message", () => ({
  Message: ({ event, readers }: { event: MatrixEvent; readers?: { userId: string; ts: number | null }[] }) => {
    const link = (event.getContent() as { link?: string }).link;
    return (
      <article id={`evt-${event.getId()}`} data-readers={readers?.map((r) => r.userId).join(",") ?? ""}>
        {event.getId()}
        {link && <a href={link}>a link</a>}
      </article>
    );
  },
}));
// What the room's composer and the thread's were last given.
const lastProps: { composer?: Record<string, unknown>; thread?: Record<string, unknown> } = {};
// Every person each was asked to mention, as given.
const mentioned: { composer: unknown[]; thread: { threadId: string; mention: unknown }[] } = { composer: [], thread: [] };
vi.mock("./Composer", () => ({
  Composer: (props: Record<string, unknown>) => {
    lastProps.composer = props;
    if (props.mention) mentioned.composer.push(props.mention);
    return null;
  },
}));
vi.mock("./PersonPanel", () => ({
  PersonPanel: ({ userId, onMention }: { userId: string; onMention?: (id: string, name: string) => void }) => (
    <aside aria-label="Person">
      {userId}
      {onMention && <button onClick={() => onMention(userId, "Bob")}>Mention</button>}
    </aside>
  ),
}));
vi.mock("./Avatar", () => ({ RoomAvatar: () => null }));
vi.mock("./MembersPanel", () => ({ MembersPanel: () => null }));
vi.mock("./RoomSettingsPanel", () => ({ RoomSettingsPanel: () => <div role="dialog" aria-label="Room settings" /> }));
vi.mock("./SearchPanel", () => ({ SearchPanel: () => null }));
vi.mock("./ThreadPanel", () => ({
  ThreadPanel: (props: { threadId: string; focus?: { eventId: string } | null; onOpenPerson?: (id: string) => void }) => {
    lastProps.thread = props as unknown as Record<string, unknown>;
    const m = (props as { mention?: unknown }).mention;
    if (m) mentioned.thread.push({ threadId: props.threadId, mention: m });
    return (
      <aside aria-label="Thread">
        thread {props.threadId} at {props.focus?.eventId ?? "none"}
        <button hidden onClick={() => props.onOpenPerson?.("@bob:hs")}>person in thread</button>
      </aside>
    );
  },
}));
vi.mock("../matrix/crypto", () => ({ encryptionUnavailable: () => null }));
vi.mock("../matrix/roomName", () => ({ roomDisplayName: () => "Room", useRoomNames: () => 0 }));

// Jumps: the date lookup and the history window are fakes driven by the tests.
const { lookups, windows, next, released, roomListeners, FakeWindow, msg, lenient } = vi.hoisted(() => {
  // Anything a fake doesn't define is a method that returns nothing (or 0 for counts).
  const lenient = <T extends object>(o: T): T =>
    new Proxy(o, {
      get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : typeof k === "string" && /Count$/.test(k) ? () => 0 : () => undefined),
    });
  function msg(id: string, ts = 1_700_000_000_000): MatrixEvent {
    return lenient({
      getId: () => id,
      getTs: () => ts,
      getType: () => "m.room.message",
      getContent: () => ({ msgtype: "m.text", body: id }),
      getWireContent: () => ({ msgtype: "m.text", body: id }),
      isDecryptionFailure: () => false,
      isState: () => false,
      getSender: () => "@a:hs",
      getTxnId: () => undefined,
      isRedacted: () => false,
      isRelation: () => false,
      getRelation: () => null,
      status: null,
    }) as unknown as MatrixEvent;
  }
  const lookups: { ts: number; resolve(id: string | null): void }[] = [];
  const windows: InstanceType<typeof FakeWindow>[] = [];
  // Newer pages the next jump's window will have; null: always "more", never
  // arriving (the SDK giving up, its token moving on); "caught-up": the
  // server says nothing follows (its token stays). `hold`: its load waits
  // until released.
  const next: { older: MatrixEvent[][]; holdOlder?: boolean; capped?: number; limit?: number; fill?: MatrixEvent[]; forward: MatrixEvent[][] | null | "caught-up"; hold: boolean; live?: MatrixEvent[] } = { older: [], forward: [], hold: false };
  const released: (() => void)[] = [];
  const roomListeners: unknown[] = [];
  const liveEvents = () => next.live ?? [msg("$live1"), msg("$live2")];
  class FakeWindow {
    events: MatrixEvent[] = [];
    forward: MatrixEvent[][] | null | "caught-up" = [];
    older: MatrixEvent[][] = next.older.map((p) => [...p]);
    token = 1;
    pages = 0;
    constructor() {
      windows.push(this);
      // As the SDK's does: a room listener it never removes itself.
      roomListeners.push(() => {});
    }
    load(id?: string) {
      if (!id) {
        this.events = liveEvents();
        this.forward = [];
        return Promise.resolve();
      }
      const fill = () => {
        this.events = next.fill ?? [msg(`${id}`), msg(`${id}-next`)];
        this.forward = Array.isArray(next.forward) ? next.forward.map((p) => [...p]) : next.forward;
      };
      if (!next.hold) {
        fill();
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => released.push(() => (fill(), resolve())));
    }
    getEvents() {
      return [...this.events];
    }
    extend() {
      return false;
    }
    canPaginate(dir: string) {
      if (dir !== "f") return this.older.length > 0;
      return (!Array.isArray(this.forward) || this.forward.length > 0);
    }
    async paginate(dir: string) {
      this.pages++;
      if (dir !== "f") {
        if (!this.older.length) return false;
        if (next.holdOlder) await new Promise<void>((resolve) => released.push(resolve));
        this.events = [...this.older.shift()!, ...this.events];
        // As the SDK's does when full: the newest are dropped, and load back.
        const over = next.capped ? this.events.splice(next.capped) : [];
        if (over.length && Array.isArray(this.forward)) this.forward.unshift(over);
        return true;
      }
      if (this.forward === null) {
        this.token += 1;
        return false;
      }
      if (this.forward === "caught-up" || !this.forward.length) return false;
      this.events = [...this.events, ...this.forward.shift()!].slice(-(next.limit ?? 1000));
      const over = next.capped ? this.events.splice(0, this.events.length - next.capped) : [];
      if (over.length) this.older.unshift(over);
      return true;
    }
  }
  return { lookups, windows, next, released, roomListeners, FakeWindow, msg, lenient };
});
vi.mock("../matrix/jump", async (actual) => ({
  ...(await actual<typeof import("../matrix/jump")>()),
  eventAt: (_c: unknown, _r: unknown, ts: number) => new Promise((resolve) => lookups.push({ ts, resolve })),
}));
vi.mock("matrix-js-sdk", async (actual) => ({ ...(await actual<typeof import("matrix-js-sdk")>()), TimelineWindow: FakeWindow }));

const { RoomView } = await import("./RoomView");

const live = [msg("$live1"), msg("$live2")];
// A message holding a link (the fake Message renders it).
const linking = (href: string) => {
  const e = msg("$linker");
  (e as unknown as { getContent(): unknown }).getContent = () => ({ msgtype: "m.text", body: href, link: href });
  return e;
};
// The room's own timeline set: one object, as the SDK's is.
const mainSet = {
  getTimelineForEvent: (id: string) => {
    const w = windows.find((x) => x.events.some((e) => e.getId() === id));
    return w ? { getPaginationToken: () => `t${w.token}` } : null;
  },
};
const room = lenient({
  roomId: "!r",
  getCanonicalAlias: () => null,
  getAltAliases: () => [],
  getLiveTimeline: () => ({ getEvents: () => live, getPaginationToken: () => null }),
  getUnfilteredTimelineSet: () => mainSet,
  listeners: () => [...roomListeners],
  off: (_e: unknown, l: unknown) => {
    const i = roomListeners.indexOf(l);
    if (i >= 0) roomListeners.splice(i, 1);
  },
  hasEncryptionStateEvent: () => false,
  getMyMembership: () => "join",
  getMembers: () => [],
  // Read receipts: whom, and the event and time each has read up to.
  // The SDK's latest position: each person's receipt, or for the sender of every message, the latest.
  getAccountData: (type: string) => (type === "m.marked_unread" ? { getContent: () => ({ unread: marked }) } : undefined),
  getReadReceiptForUserId: (userId: string, _: boolean, type: string) => (type === "m.read" && receipts[userId] ? { eventId: receipts[userId].eventId, data: { ts: receipts[userId].ts } } : null),
  getEventReadUpTo: (userId: string) => receipts[userId]?.eventId ?? (userId === "@a:hs" ? live[live.length - 1]?.getId() : null) ?? null,
  getReceiptsForEvent: (e: MatrixEvent) =>
    Object.entries(receipts)
      .filter(([, r]) => r.eventId === e.getId())
      .map(([userId, r]) => ({ type: "m.read", userId, data: { ts: r.ts } })),
  currentState: {
    getStateEvents: (type: string) =>
      type === "m.room.pinned_events" && pinned.length
        ? { getContent: () => ({ pinned }) }
        : type === "m.room.tombstone" && tombstone
          ? { getContent: () => tombstone, getSender: () => "@admin:old.hs" }
          : undefined,
    maySendStateEvent: () => true,
  },
  findPredecessor: () => predecessor,
  relations: { getChildEventsForEvent: () => undefined },
}) as unknown as Room;
// The room's pins, for the pinned bar.
let pinned: string[] = [];
// Marked as unread.
let marked = false;
const setAccountData = vi.fn(async (..._: unknown[]) => ({}));
let receipts: Record<string, { eventId: string; ts: number }> = {};
// Its upgrade: what replaced it, and what it replaced.
let tombstone: { body?: string; replacement_room?: string } | null = null;
let predecessor: { roomId: string; eventId?: string; viaServers?: string[] } | null = null;
const other = lenient({ roomId: "!other:hs", getMyMembership: () => "join", getCanonicalAlias: () => "#other:hs", getAltAliases: () => [] }) as unknown as Room;
const client = Object.assign(new EventEmitter(), {
  getUserId: () => "@me:hs",
  getIgnoredUsers: () => [],
  isUserIgnored: () => false,
  getRoom: (id: string) => (id === "!r" ? room : id === "!other:hs" ? other : null),
  getRooms: () => [room, other],
  sendReadReceipt: vi.fn(async () => ({})),
  setRoomAccountData: (...args: unknown[]) => setAccountData(...args),
  joinRoom: vi.fn(async () => ({})),
}) as unknown as MatrixClient;

beforeEach(() => {
  lookups.length = 0;
  windows.length = 0;
  next.forward = [[msg("$more")]];
  next.hold = false;
  next.live = undefined;
  released.length = 0;
  roomListeners.length = 0;
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  Element.prototype.scrollTo = vi.fn() as never;
});
afterEach(cleanup);

function show() {
  showWith();
}
function showWith(props: { target?: { eventId: string; n: number } | null; navigate?: (t: Target) => void; onTargetTaken?: () => void } = {}) {
  const tree = (p: typeof props) => (
    <ClientContext.Provider value={client}>
      <NavigateContext.Provider value={p.navigate ?? (() => {})}>
        <RoomView room={room} onBack={() => {}} target={p.target} onTargetTaken={p.onTargetTaken} />
      </NavigateContext.Provider>
    </ClientContext.Provider>
  );
  const r = render(tree(props));
  return { ...r, rerenderWith: (p: typeof props) => r.rerender(tree(p)) };
}

async function jumpVia(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "Jump to date" }));
  fireEvent.click(screen.getByRole("menuitem", { name: label }));
}

const flush = () => act(async () => {
  await new Promise((r) => setTimeout(r, 0));
});

const latestButton = () => screen.queryByRole("button", { name: /Jump to latest/ });

describe("going to a thread reply", () => {
  afterEach(() => {
    delete (client as unknown as Record<string, unknown>).supportsThreads;
    delete (client as unknown as Record<string, unknown>).fetchRoomEvent;
  });

  it("opens its thread at the reply, with the room at the thread's root", async () => {
    Object.assign(client, {
      supportsThreads: () => true,
      fetchRoomEvent: vi.fn(async () => ({ event_id: "$reply", origin_server_ts: 5, content: { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } } })),
    });
    const { rerenderWith } = showWith();
    rerenderWith({ target: { eventId: "$reply", n: 1 } });
    await flush();
    await flush();
    expect(screen.getByRole("complementary", { name: "Thread" }).textContent).toBe("thread $root at $reply" + "person in thread");
    // Mention, for a person opened from the thread, goes to the thread's composer.
    fireEvent.click(screen.getByText("person in thread"));
    mentioned.composer.length = 0;
    mentioned.thread.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Mention" }));
    expect(mentioned.thread).toEqual([{ threadId: "$root", mention: expect.objectContaining({ userId: "@bob:hs", name: "Bob" }) }]);
    expect(mentioned.composer).toEqual([]);
    // Used once: it's gone again, so a thread shown later doesn't take it.
    expect(lastProps.thread!.mention ?? null).toBeNull();
    // The room's view loaded around the root, not the reply.
    expect(windows.at(-1)!.events.map((e) => e.getId())).toContain("$root");
  });

  it("drops a slow lookup once a newer jump has started", async () => {
    let answer!: (raw: unknown) => void;
    Object.assign(client, {
      supportsThreads: () => true,
      fetchRoomEvent: vi.fn((_r: string, id: string) =>
        id === "$slow"
          ? new Promise((ok) => (answer = ok))
          : Promise.resolve({ event_id: id, origin_server_ts: 5, content: { body: "x" } }),
      ),
    });
    const { rerenderWith } = showWith();
    rerenderWith({ target: { eventId: "$slow", n: 1 } });
    await flush();
    rerenderWith({ target: { eventId: "$fast", n: 2 } });
    await flush();
    await flush();
    const count = windows.length;
    // The first link was to a thread reply, and its lookup ends last.
    await act(async () => answer({ event_id: "$slow", origin_server_ts: 5, content: { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } } }));
    await flush();
    expect(screen.queryByRole("complementary", { name: "Thread" })).toBeNull();
    expect(windows).toHaveLength(count);
    expect(screen.getByText("$fast")).toBeTruthy();
  });

  it("jumps in the room as before for a message in the room's own timeline", async () => {
    Object.assign(client, {
      supportsThreads: () => true,
      fetchRoomEvent: vi.fn(async () => ({ event_id: "$plain", origin_server_ts: 5, content: { body: "x" } })),
    });
    const { rerenderWith } = showWith();
    rerenderWith({ target: { eventId: "$plain", n: 1 } });
    await flush();
    await flush();
    expect(screen.queryByRole("complementary", { name: "Thread" })).toBeNull();
    expect(windows.at(-1)!.events.map((e) => e.getId())).toContain("$plain");
  });
});

describe("jumping to a date", () => {
  it("lands on the message the lookup found, in history, with a way back", async () => {
    next.forward = null; // stays in history
    show();
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    expect(screen.getByText("$found")).toBeTruthy();
    expect(screen.queryByText("$live1")).toBeNull();
    expect(document.getElementById("evt-$found")!.scrollIntoView).toHaveBeenCalled();
    fireEvent.click(latestButton()!);
    expect(screen.getByText("$live1")).toBeTruthy();
    expect(latestButton()).toBeNull();
  });

  it("ignores a slow earlier jump, whether its lookup or its loading finishes last", async () => {
    next.forward = null; // stays in history
    show();
    await jumpVia("Last month");
    await jumpVia("Last week");
    await act(async () => lookups[1].resolve("$week"));
    await flush();
    await act(async () => lookups[0].resolve("$month"));
    await flush();
    expect(screen.getByText("$week")).toBeTruthy();
    expect(screen.queryByText("$month")).toBeNull();

    // Loading out of order: A's history arrives after B's is shown.
    next.hold = true;
    await jumpVia("Last month");
    await act(async () => lookups[2].resolve("$a"));
    await jumpVia("Last week");
    await act(async () => lookups[3].resolve("$b"));
    await act(async () => released[1]());
    await flush();
    await act(async () => released[0]());
    await flush();
    expect(screen.getByText("$b")).toBeTruthy();
    expect(screen.queryByText("$a")).toBeNull();

    // And a jump finishing after Jump to latest stays out of the way.
    next.hold = false;
    await jumpVia("The beginning");
    fireEvent.click(latestButton()!);
    await act(async () => lookups[4].resolve("$start"));
    await flush();
    expect(screen.queryByText("$start")).toBeNull();
    expect(screen.getByText("$live1")).toBeTruthy();
  });

  it("loads newer pages near the bottom until the present, keeping what's loaded", async () => {
    show();
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    await flush();
    // jsdom's scroller sits at the bottom, so the next page loads by itself;
    // with none left, that's the present, in the same view.
    expect(screen.getByText("$more")).toBeTruthy();
    expect(screen.getByText("$found")).toBeTruthy();
    expect(latestButton()).toBeNull();
  });

  it("stops loading by itself when the server gives up, with a way to try again", async () => {
    next.forward = null;
    show();
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    await flush();
    expect(screen.getByText(/Couldn't load later messages/)).toBeTruthy();
    // Still in history: not taken to the latest.
    expect(latestButton()).toBeTruthy();
  });

  it("carries on from the live timeline once history has caught up to a gap", async () => {
    next.forward = "caught-up";
    show();
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    await flush();
    expect(screen.queryByText(/Couldn't load later messages/)).toBeNull();
    expect(screen.getByText("$live2")).toBeTruthy();
    expect(latestButton()).toBeNull();
  });

  it("after a gap in the live timeline, a view following it moves to the new one; history stays", async () => {
    next.forward = null; // stays in history
    show();
    expect(windows).toHaveLength(1);
    // The SDK starts a new live timeline (and gives the old one a forward token).
    windows[0].forward = null;
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    expect(windows).toHaveLength(2);
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    const count = windows.length;
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    expect(windows).toHaveLength(count);
    expect(screen.getByText("$found")).toBeTruthy();
  });

  it("leaves the room's view alone when a thread's timeline resets", async () => {
    show();
    expect(windows).toHaveLength(1);
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room, { thread: "a thread's set" });
    });
    expect(windows).toHaveLength(1);
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room, mainSet);
    });
    expect(windows).toHaveLength(2);
  });

  it("stays in history when you reply in a thread, but not when you send to the room", async () => {
    next.forward = null; // stays in history
    show();
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    expect(latestButton()).toBeTruthy();
    const echo = (thread?: string) => Object.assign(msg("~1"), { getSender: () => "@me:hs", threadRootId: thread, isThreadRoot: false });
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.localEchoUpdated", echo("$root"), room);
    });
    expect(latestButton()).toBeTruthy();
    const sent = echo();
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.localEchoUpdated", sent, room);
    });
    expect(latestButton()).toBeNull();
    // Back at the latest, that message's later updates don't pull you down
    // again once you've scrolled up.
    await flush();
    const el = document.querySelector(".timeline-scroller") as HTMLElement;
    el.scrollTop = -300;
    fireEvent.scroll(el);
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.localEchoUpdated", sent, room);
    });
    expect(el.scrollTop).toBe(-300);
  });

  it("drops a jump still loading when the room view closes, leaving no window behind", async () => {
    next.hold = true;
    const { unmount } = showWith();
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    expect(roomListeners).toHaveLength(2); // the live view's and the jump's
    unmount();
    await act(async () => released[0]());
    await flush();
    // Both disposed: the live view on unmount, the jump's once dropped.
    expect(roomListeners).toHaveLength(0);
  });

  it("never sends a read receipt from history", async () => {
    next.forward = null;
    (client.sendReadReceipt as ReturnType<typeof vi.fn>).mockClear();
    show();
    // In the live timeline, at the bottom and focused, it does.
    expect(client.sendReadReceipt).toHaveBeenCalled();
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    window.dispatchEvent(new Event("focus"));
    await flush();
    // Only for the live timeline's newest, never for an event in history.
    const ids = (client.sendReadReceipt as ReturnType<typeof vi.fn>).mock.calls.map(([e]) => (e as MatrixEvent).getId());
    expect(ids.every((id) => id === "$live2")).toBe(true);
  });
});

describe("the header's More menu (#192)", () => {
  it("offers jump to date, which opens the date menu", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "More room options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Jump to date" }));
    expect(screen.getByRole("menuitem", { name: "Last week" })).toBeTruthy();
  });

  it("offers room settings", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "More room options" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Room settings" }));
    expect(screen.queryByRole("menu", { name: "More room options" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Room settings" })).toBeTruthy();
  });
});

describe("links to messages", () => {
  beforeEach(() => {
    next.forward = null; // a jump stays in history
  });

  it("jumps to the message a link opened the room at, and again for a new request", async () => {
    const taken = vi.fn();
    const { rerenderWith } = showWith({ target: { eventId: "$linked", n: 1 }, onTargetTaken: taken });
    await flush();
    // Taken once, so reopening the room later doesn't jump again.
    expect(taken).toHaveBeenCalledTimes(1);
    expect(screen.getByText("$linked")).toBeTruthy();
    expect(screen.queryByText("$live1")).toBeNull();
    fireEvent.click(latestButton()!);
    await flush();
    expect(screen.getByText("$live1")).toBeTruthy();
    rerenderWith({ target: { eventId: "$again", n: 2 } });
    await flush();
    expect(screen.getByText("$again")).toBeTruthy();
  });

  it("marks nothing read in the live view shown while a link's message loads", async () => {
    next.hold = true;
    (client.sendReadReceipt as ReturnType<typeof vi.fn>).mockClear();
    showWith({ target: { eventId: "$old", n: 1 } });
    window.dispatchEvent(new Event("focus"));
    await flush();
    expect(client.sendReadReceipt).not.toHaveBeenCalled();
    await act(async () => released[0]());
    await flush();
    expect(screen.getByText("$old")).toBeTruthy();
    expect(client.sendReadReceipt).not.toHaveBeenCalled();
  });

  it("follows a link to a message here in place, and to another room we're in through the app", async () => {
    const navigate = vi.fn();
    next.live = [msg("$live1"), linking("https://matrix.to/#/!r/$here")];
    showWith({ navigate });
    fireEvent.click(screen.getByText("a link"));
    await flush();
    expect(screen.getByText("$here")).toBeTruthy();
    expect(navigate).not.toHaveBeenCalled();

    cleanup();
    next.live = [msg("$live1"), linking("https://matrix.to/#/%23other%3Ahs/%24there")];
    showWith({ navigate });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    screen.getByText("a link").dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(navigate).toHaveBeenCalledWith({ roomId: "!other:hs", eventId: "$there" });
  });

  it("opens the person a mention links to; Mention goes to the room's composer", () => {
    next.live = [linking("https://matrix.to/#/%40bob%3Ahs")];
    showWith();
    expect(fireEvent.click(screen.getByText("a link"))).toBe(false);
    expect(screen.getByRole("complementary", { name: "Person" }).textContent).toContain("@bob:hs");
    mentioned.composer.length = 0;
    fireEvent.click(screen.getByRole("button", { name: "Mention" }));
    expect(screen.queryByRole("complementary", { name: "Person" })).toBeNull();
    expect(mentioned.composer).toEqual([expect.objectContaining({ userId: "@bob:hs", name: "Bob" })]);
    expect(lastProps.composer!.mention ?? null).toBeNull();
  });

  it("leaves links to rooms we're not in, and other links, to the browser", () => {
    const navigate = vi.fn();
    next.live = [linking("https://matrix.to/#/!elsewhere:hs/$x")];
    showWith({ navigate });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    screen.getByText("a link").dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("jumping to the bottom (#130)", () => {
  const scrollTo = (top: number) => {
    const el = document.querySelector(".timeline-scroller") as HTMLElement;
    Object.defineProperty(el, "clientHeight", { configurable: true, value: 500 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: 10_000 });
    el.scrollTop = top;
    fireEvent.scroll(el);
    return el;
  };
  const bottomButton = () => screen.queryByRole("button", { name: /Jump to bottom|new message/ });

  it("shows once you're more than a screen up, scrolls to the bottom, and hides there", () => {
    show();
    expect(bottomButton()).toBeNull();
    scrollTo(-300);
    expect(bottomButton()).toBeNull();
    const el = scrollTo(-2000);
    expect(bottomButton()!.textContent).toBe("Jump to bottom ↓");
    fireEvent.click(bottomButton()!);
    expect(el.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    scrollTo(0);
    expect(bottomButton()).toBeNull();
  });

  it("scrolls down to a message you send while scrolled up (#208), once, and not for a reaction", async () => {
    show();
    const el = scrollTo(-300);
    const mine = (id: string, type = "m.room.message") =>
      Object.assign(msg(id), { getSender: () => "@me:hs", getType: () => type, threadRootId: undefined, isThreadRoot: false });
    const sent = mine("~1");
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.localEchoUpdated", sent, room);
    });
    // At once, and the place-keeper doesn't put it back as the message
    // re-renders (it arrives, then its update).
    expect(el.scrollTop).toBe(0);
    next.live = [msg("$live1"), msg("$live2"), sent];
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    expect(el.scrollTop).toBe(0);
    // The same message's later updates (sent, say) don't pull you down again.
    scrollTo(-300);
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.localEchoUpdated", sent, room);
    });
    // Nor does a reaction to an older message.
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.localEchoUpdated", mine("~2", "m.reaction"), room);
    });
    expect(el.scrollTop).toBe(-300);
  });

  it("brings new messages into view when at the bottom, or a hair above it (#235)", async () => {
    show();
    const el = scrollTo(-30);
    const made = new Map<string, ReturnType<typeof msg>>();
    const arrive = async (...ids: string[]) => {
      next.live = ids.map((id) => made.get(id) ?? made.set(id, id.startsWith("$react") ? Object.assign(msg(id), { getType: () => "m.reaction" }) : msg(id)).get(id)!);
      await act(async () => {
        (client as unknown as EventEmitter).emit("Room.timelineReset", room);
      });
    };
    await arrive("$live1", "$live2", "$new1");
    expect(el.scrollTop).toBe(0);
    // A reaction has no row of its own: starting to scroll up isn't undone by one.
    scrollTo(-60);
    await arrive("$live1", "$live2", "$new1", "$react1");
    expect(el.scrollTop).toBe(-60);
    // With a message in the same batch, it is news.
    await arrive("$live1", "$live2", "$new1", "$react1", "$new2", "$react2");
    expect(el.scrollTop).toBe(0);
    // The last row going away isn't news either.
    scrollTo(-60);
    await arrive("$live1", "$live2", "$new1", "$react1");
    expect(el.scrollTop).toBe(-60);
    // Right at the bottom, the browser must not hold the older rows still.
    scrollTo(-1);
    expect(el.style.getPropertyValue("overflow-anchor")).toBe("none");
    scrollTo(-20);
    expect(el.style.getPropertyValue("overflow-anchor")).toBe("auto");
    // Scrolled up to read, nothing moves.
    scrollTo(-300);
    expect(el.style.getPropertyValue("overflow-anchor")).toBe("auto");
    await arrive("$live1", "$live2", "$new1", "$new2", "$new3");
    expect(el.scrollTop).toBe(-300);
  });

  it("keeps your place when the whole room moves (its opening animation), not only the row", async () => {
    show();
    const el = scrollTo(-1000);
    // The room is mid-animation: everything, scroller and rows, 6px lower
    // than when the place was noted at the last scroll.
    let shift = 0;
    const rect = (top: number) => ({ top, bottom: top + 40, left: 0, right: 400, width: 400, height: 40, x: 0, y: top, toJSON() {} }) as DOMRect;
    const rowSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this === el) return { ...rect(shift), bottom: shift + 500, height: 500 } as DOMRect;
      return rect(200 + shift);
    });
    fireEvent.scroll(el); // notes the place
    shift = 6;
    next.live = [msg("$live1"), msg("$live2"), msg("$new1")];
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    expect(el.scrollTop).toBe(-1000);
    rowSpy.mockRestore();
  });

  it("counts others' messages that arrive while you're away", async () => {
    show();
    scrollTo(-2000);
    next.live = [msg("$live1"), msg("$live2"), msg("$new1")];
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    expect(bottomButton()!.textContent).toBe("1 new message ↓");
    next.live = [msg("$live1"), msg("$live2"), msg("$new1"), msg("$new2")];
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    expect(bottomButton()!.textContent).toBe("2 new messages ↓");
    // Your own (sent from another device, say) aren't news to you.
    const mine = msg("$mine");
    (mine as unknown as { getSender(): string }).getSender = () => "@me:hs";
    next.live = [msg("$live1"), msg("$live2"), msg("$new1"), msg("$new2"), mine];
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    expect(bottomButton()!.textContent).toBe("2 new messages ↓");
    // Back at the bottom the count starts over.
    scrollTo(0);
    scrollTo(-2000);
    expect(bottomButton()!.textContent).toBe("Jump to bottom ↓");
  });

  it("counts every message in a batch, even one ending in yours, and nothing that isn't a message", async () => {
    show();
    scrollTo(-2000);
    const mine = msg("$mine");
    (mine as unknown as { getSender(): string }).getSender = () => "@me:hs";
    const topic = msg("$topic");
    Object.assign(topic, { getType: () => "m.room.topic", isState: () => true, getContent: () => ({ topic: "t" }) });
    next.live = [msg("$live1"), msg("$live2"), msg("$a"), topic, msg("$b"), mine];
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    expect(bottomButton()!.textContent).toBe("2 new messages ↓");
  });

  it("counts nothing paged in from history on the way back to the present", async () => {
    next.forward = [[msg("$more1"), msg("$more2")]];
    show();
    await jumpVia("Last week");
    // Far from the bottom of what loads, so nothing more loads by itself
    // (set quietly: you didn't scroll the live timeline).
    const el = document.querySelector(".timeline-scroller") as HTMLElement;
    Object.defineProperty(el, "clientHeight", { configurable: true, value: 500 });
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: 10_000 });
    el.scrollTop = -2000;
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    expect(screen.queryByText("$more2")).toBeNull();
    scrollTo(-2000);
    // Near the bottom: the rest loads, and that's the present.
    scrollTo(-200);
    await flush();
    await flush();
    expect(screen.getByText("$more2")).toBeTruthy();
    expect(latestButton()).toBeNull();
    scrollTo(-2000);
    expect(bottomButton()!.textContent).toBe("Jump to bottom ↓");
  });

  it("keeps the count until you reach the bottom, not just come near it", async () => {
    show();
    scrollTo(-2000);
    next.live = [msg("$live1"), msg("$live2"), msg("$a")];
    await act(async () => {
      (client as unknown as EventEmitter).emit("Room.timelineReset", room);
    });
    scrollTo(-300);
    scrollTo(-2000);
    expect(bottomButton()!.textContent).toBe("1 new message ↓");
  });
});


describe("people you've ignored", () => {
  afterEach(() => {
    Object.assign(client, { getIgnoredUsers: () => [] });
  });

  it("hides their messages already loaded, and shows them again once unignored", async () => {
    const theirs = Object.assign(Object.create(msg("$theirs")), { getSender: () => "@pest:hs" }) as MatrixEvent;
    next.live = [msg("$live1"), theirs];
    Object.assign(client, { getIgnoredUsers: () => ["@pest:hs"] });
    show();
    await flush();
    expect(screen.getByText("$live1")).toBeTruthy();
    expect(screen.queryByText("$theirs")).toBeNull();
    Object.assign(client, { getIgnoredUsers: () => [] });
    await act(async () => {
      (client as unknown as EventEmitter).emit("accountData", { getType: () => "m.ignored_user_list" });
      await new Promise((r) => requestAnimationFrame(r));
    });
    expect(screen.getByText("$theirs")).toBeTruthy();
  });
});

describe("the room's pinned messages", () => {
  afterEach(() => {
    pinned = [];
  });

  it("shows the pinned bar under the header when there are pins", async () => {
    show();
    expect(screen.queryByRole("region", { name: "Pinned messages" })).toBeNull();
    cleanup();
    pinned = ["$live1"];
    show();
    await flush();
    expect(screen.getByRole("region", { name: "Pinned messages" }).textContent).toContain("Pinned");
  });
});

describe("older messages (#251)", () => {
  afterEach(() => {
    next.older = [];
    next.holdOlder = false;
    next.fill = undefined;
    next.limit = undefined;
    next.capped = undefined;
  });
  const touch = (type: string) => {
    const e = new Event(type, { bubbles: true });
    return Object.defineProperty(e, "changedTouches", { get: () => [{ identifier: 1, target: e.target }] });
  };
  const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

  it("aren't added while a finger scrolls, but once that has come to rest", async () => {
    next.older = [[msg("$older1")], [msg("$older2")]];
    // jsdom lays nothing out, so the room seems short and loads by itself: from the first page on, with a finger down.
    const proto = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(10_000);
    show();
    await wait(0);
    expect(document.getElementById("evt-$older1")).toBeNull();
    const row = document.getElementById("evt-$live1")!;
    const scroller = document.querySelector(".timeline-scroller")!;
    row.dispatchEvent(touch("touchstart"));
    proto.mockReturnValue(0);
    fireEvent.scroll(scroller);
    await wait(100);
    expect(screen.getByText("Loading earlier messages…")).toBeTruthy();
    expect(document.getElementById("evt-$older1")).toBeNull();
    row.dispatchEvent(touch("touchend"));
    await wait(50);
    expect(document.getElementById("evt-$older1")).toBeNull();
    proto.mockReturnValue(10_000);
    await wait(300);
    expect(document.getElementById("evt-$older1")).toBeTruthy();
    expect(document.getElementById("evt-$older2")).toBeNull();
    proto.mockRestore();
  });
});

describe("paging one way at a time (#251)", () => {
  afterEach(() => {
    next.older = [];
    next.holdOlder = false;
    next.fill = undefined;
    next.limit = undefined;
    next.capped = undefined;
  });
  const wait = (ms: number) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));
  const size = (client: number, scroll: number) => {
    const el = document.querySelector<HTMLElement>(".timeline-scroller")!;
    Object.defineProperty(el, "clientHeight", { configurable: true, value: client });
    Object.defineProperty(el, "scrollHeight", { configurable: true, value: scroll });
    return el;
  };

  it("doesn't hold up a jump for the view it replaces", async () => {
    next.older = [[msg("$older1")]];
    next.holdOlder = true;
    const { rerenderWith } = showWith();
    await wait(0);
    expect(released).toHaveLength(1);
    next.older = [];
    next.fill = [Object.assign(msg("$react"), { getType: () => "m.reaction" })];
    next.forward = [[msg("$landed")]];
    rerenderWith({ target: { eventId: "$react", n: 1 } });
    await wait(50);
    expect(document.getElementById("evt-$landed")?.classList.contains("jump-target")).toBe(true);
    await act(async () => released[0]());
  });

  it("loads older ones that were due once a page of newer ones is done with", async () => {
    next.older = [[msg("$older1")]];
    next.forward = null;
    const { rerenderWith } = showWith();
    size(500, 10_000).scrollTop = -5000;
    rerenderWith({ target: { eventId: "$there", n: 1 } });
    await wait(50);
    expect(document.getElementById("evt-$there")).toBeTruthy();
    expect(document.getElementById("evt-$older1")).toBeNull();
    const el = size(500, 700);
    el.scrollTop = -200;
    fireEvent.scroll(el);
    await wait(50);
    expect(document.getElementById("evt-$older1")).toBeTruthy();
  });

  it("loads them too when a full window took in a page at once, with nothing to show for it", async () => {
    next.older = [[msg("$older1")]];
    next.forward = [[Object.assign(msg("$react"), { getType: () => "m.reaction" })]];
    next.limit = 2;
    const { rerenderWith } = showWith();
    size(500, 10_000).scrollTop = -5000;
    rerenderWith({ target: { eventId: "$there", n: 1 } });
    await wait(50);
    const el = size(500, 700);
    el.scrollTop = -200;
    // Done before React renders again, so it never sees it loading.
    await act(async () => {
      el.dispatchEvent(new Event("scroll"));
      await new Promise((r) => setTimeout(r, 0));
    });
    await wait(50);
    expect(document.getElementById("evt-$older1")).toBeTruthy();
  });

  it("doesn't go back and forth by itself when a full window doesn't fill the screen", async () => {
    next.older = [[msg("$older1"), msg("$older2")]];
    next.capped = 2;
    show();
    await wait(300);
    const w = windows[windows.length - 1];
    expect(w.pages).toBe(2);
    expect(document.getElementById("evt-$live2")).toBeTruthy();
    // Nor for a scroll nobody made: keeping the place as rows come and go is one.
    const el = document.querySelector(".timeline-scroller")!;
    for (let i = 0; i < 3; i++) {
      fireEvent.scroll(el);
      await wait(50);
    }
    expect(w.pages).toBe(2);
    // Someone's own still asks for them.
    fireEvent.wheel(el);
    fireEvent.scroll(el);
    await wait(300);
    expect(w.pages).toBe(4);
    fireEvent.scroll(el);
    await wait(50);
    expect(w.pages).toBe(4);
  });

  it("shows a new message in an empty room while older ones are held back", async () => {
    next.live = [];
    next.older = [[msg("$older1")]];
    next.holdOlder = true;
    show();
    await wait(0);
    const w = windows[windows.length - 1];
    const finger = (type: string) => {
      const e = new Event(type, { bubbles: true });
      return Object.defineProperty(e, "changedTouches", { get: () => [{ identifier: 1, target: e.target }] });
    };
    const el = document.querySelector(".timeline-scroller")!;
    el.dispatchEvent(finger("touchstart"));
    const arrives = (e: MatrixEvent, liveEvent = true) => act(async () => void (client as unknown as EventEmitter).emit("Room.timeline", e, room, false, false, { liveEvent }));
    const fresh = msg("$new");
    w.events = [fresh];
    await arrives(fresh);
    await wait(50);
    expect(document.getElementById("evt-$new")).toBeTruthy();
    await act(async () => released[0]());
    // The older ones were kept from before a gap: the SDK says nothing of them.
    // And these came in late, for history that was on screen before.
    const late = msg("$late");
    await arrives(late, false);
    const another = msg("$new2");
    w.events = [late, ...w.events, another];
    await arrives(another);
    await wait(50);
    expect(document.getElementById("evt-$new2")).toBeTruthy();
    expect(document.getElementById("evt-$new")).toBeTruthy();
    expect(document.getElementById("evt-$older1")).toBeNull();
    expect(document.getElementById("evt-$late")).toBeNull();
    el.dispatchEvent(finger("touchend"));
    await wait(300);
    expect(document.getElementById("evt-$older1")).toBeTruthy();
  });
});

describe("where the unread messages start (#245)", () => {
  afterEach(() => {
    receipts = {};
    marked = false;
  });

  it("shows a line above the first of them", () => {
    receipts = { "@me:hs": { eventId: "$live1", ts: 1 } };
    show();
    expect(screen.getByRole("separator", { name: "Unread messages from here" }).nextElementSibling?.id).toBe("evt-$live2");
  });

  it("clears the room's mark as unread once the app has caught up, and only then", async () => {
    const stop = trackFreshness(client);
    const sync = () => act(async () => void (client as unknown as EventEmitter).emit("sync", "SYNCING", null, {}));
    show();
    expect(setAccountData).not.toHaveBeenCalled();
    marked = true;
    await sync();
    expect(setAccountData).toHaveBeenCalledTimes(1);
    // Marked again in the same visit, it stays so.
    await sync();
    expect(setAccountData).toHaveBeenCalledTimes(1);
    stop();
  });
});

describe("read receipts", () => {
  afterEach(() => {
    receipts = {};
  });

  it("shows who has read up to each message under it, and not you", async () => {
    receipts = { "@b:hs": { eventId: "$live2", ts: 1_700_000_100_000 }, "@c:hs": { eventId: "$live1", ts: 1_700_000_050_000 }, "@me:hs": { eventId: "$live2", ts: 1 } };
    show();
    await flush();
    const readersOf = (id: string) => document.getElementById(`evt-${id}`)!.dataset.readers;
    // @a:hs sent both messages, so has read up to the latest.
    expect(readersOf("$live2")).toBe("@b:hs,@a:hs");
    expect(readersOf("$live1")).toBe("@c:hs");
  });

  it("leaves out people you've ignored", async () => {
    receipts = { "@b:hs": { eventId: "$live2", ts: 1_700_000_100_000 } };
    vi.spyOn(client, "getIgnoredUsers").mockReturnValue(["@b:hs"]);
    show();
    await flush();
    expect(document.getElementById("evt-$live2")!.dataset.readers).toBe("@a:hs");
  });
});

describe("an upgraded room", () => {
  afterEach(() => {
    tombstone = null;
    predecessor = null;
    vi.mocked(client.joinRoom).mockClear();
  });

  it("replaces the composer with a way to the new room, joining it first", async () => {
    tombstone = { body: "Moved for the new room version", replacement_room: "!new:new.hs" };
    const navigate = vi.fn();
    showWith({ navigate });
    expect(screen.queryByRole("textbox")).toBeNull();
    const note = screen.getByRole("status");
    expect(note.textContent).toContain("This room has been replaced");
    expect(note.textContent).toContain("Moved for the new room version");
    fireEvent.click(screen.getByRole("button", { name: "Go to the new room" }));
    await flush();
    expect(client.joinRoom).toHaveBeenCalledWith("!new:new.hs", { viaServers: ["old.hs", "new.hs"] });
    expect(navigate).toHaveBeenCalledWith({ roomId: "!new:new.hs", eventId: undefined });
  });

  it("goes straight to a new room you're already in", async () => {
    tombstone = { replacement_room: "!other:hs" };
    const navigate = vi.fn();
    showWith({ navigate });
    fireEvent.click(screen.getByRole("button", { name: "Go to the new room" }));
    await flush();
    expect(client.joinRoom).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ roomId: "!other:hs", eventId: undefined });
  });

  it("says when the new room can't be joined, and stays put", async () => {
    tombstone = { replacement_room: "!new:new.hs" };
    vi.mocked(client.joinRoom).mockRejectedValueOnce(new Error("Forbidden"));
    const navigate = vi.fn();
    showWith({ navigate });
    fireEvent.click(screen.getByRole("button", { name: "Go to the new room" }));
    await flush();
    expect(screen.getByRole("alert").textContent).toContain("Forbidden");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("ignores a tombstone that points nowhere", () => {
    tombstone = { body: "gone" };
    show();
    expect(screen.queryByText(/has been replaced/)).toBeNull();
  });

  it("asks before joining an older room you aren't in, naming it", async () => {
    predecessor = { roomId: "!elsewhere:x.hs", eventId: "$last" };
    const navigate = vi.fn();
    showWith({ navigate });
    fireEvent.click(screen.getByRole("button", { name: "See older messages" }));
    expect(client.joinRoom).not.toHaveBeenCalled();
    expect(screen.getByText("!elsewhere:x.hs")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "See older messages" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "See older messages" }));
    fireEvent.click(screen.getByRole("button", { name: "Join" }));
    await flush();
    expect(client.joinRoom).toHaveBeenCalledWith("!elsewhere:x.hs", { viaServers: ["x.hs"] });
    expect(navigate).toHaveBeenCalledWith({ roomId: "!elsewhere:x.hs", eventId: "$last" });
  });

  it("keeps the way to the new room ahead of a long reason", () => {
    tombstone = { body: "x".repeat(5000), replacement_room: "!new:new.hs" };
    show();
    const note = screen.getByRole("status");
    const button = screen.getByRole("button", { name: "Go to the new room" });
    const reason = note.querySelector(".upgrade-reason")!;
    expect(button.compareDocumentPosition(reason) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("links back to the older room at the start of the new one's history", async () => {
    predecessor = { roomId: "!other:hs", eventId: "$last" };
    const navigate = vi.fn();
    showWith({ navigate });
    await flush();
    expect(screen.queryByText(/This is the start of/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "See older messages" }));
    await flush();
    expect(navigate).toHaveBeenCalledWith({ roomId: "!other:hs", eventId: "$last" });
  });
});

