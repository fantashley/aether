import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EventEmitter } from "events";
import type { MatrixClient, MatrixEvent, Room } from "matrix-js-sdk";
import { ClientContext } from "../matrix/hooks";

// The room view's children aren't under test: messages are bare rows.
vi.mock("./Message", () => ({
  Message: ({ event }: { event: MatrixEvent }) => <article id={`evt-${event.getId()}`}>{event.getId()}</article>,
}));
vi.mock("./Composer", () => ({ Composer: () => null }));
vi.mock("./Avatar", () => ({ RoomAvatar: () => null }));
vi.mock("./MembersPanel", () => ({ MembersPanel: () => null }));
vi.mock("./RoomSettingsPanel", () => ({ RoomSettingsPanel: () => null }));
vi.mock("./SearchPanel", () => ({ SearchPanel: () => null }));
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
  const next: { forward: MatrixEvent[][] | null | "caught-up"; hold: boolean } = { forward: [], hold: false };
  const released: (() => void)[] = [];
  const roomListeners: unknown[] = [];
  const liveEvents = () => [msg("$live1"), msg("$live2")];
  class FakeWindow {
    events: MatrixEvent[] = [];
    forward: MatrixEvent[][] | null | "caught-up" = [];
    token = 1;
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
        this.events = [msg(`${id}`), msg(`${id}-next`)];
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
      return dir === "f" && (!Array.isArray(this.forward) || this.forward.length > 0);
    }
    async paginate(dir: string) {
      if (dir !== "f") return false;
      if (this.forward === null) {
        this.token += 1;
        return false;
      }
      if (this.forward === "caught-up" || !this.forward.length) return false;
      this.events = [...this.events, ...this.forward.shift()!];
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
const room = lenient({
  roomId: "!r",
  getLiveTimeline: () => ({ getEvents: () => live, getPaginationToken: () => null }),
  getUnfilteredTimelineSet: () => ({
    getTimelineForEvent: (id: string) => {
      const w = windows.find((x) => x.events.some((e) => e.getId() === id));
      return w ? { getPaginationToken: () => `t${w.token}` } : null;
    },
  }),
  listeners: () => [...roomListeners],
  off: (_e: unknown, l: unknown) => {
    const i = roomListeners.indexOf(l);
    if (i >= 0) roomListeners.splice(i, 1);
  },
  hasEncryptionStateEvent: () => false,
  getMyMembership: () => "join",
  getMembers: () => [],
  currentState: { getStateEvents: () => undefined },
  relations: { getChildEventsForEvent: () => undefined },
}) as unknown as Room;
const client = Object.assign(new EventEmitter(), {
  getUserId: () => "@me:hs",
  sendReadReceipt: vi.fn(async () => ({})),
}) as unknown as MatrixClient;

beforeEach(() => {
  lookups.length = 0;
  windows.length = 0;
  next.forward = [[msg("$more")]];
  next.hold = false;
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
function showWith() {
  return render(
    <ClientContext.Provider value={client}>
      <RoomView room={room} onBack={() => {}} />
    </ClientContext.Provider>,
  );
}

async function jumpVia(label: string) {
  fireEvent.click(screen.getByRole("button", { name: "Jump to date" }));
  fireEvent.click(screen.getByRole("menuitem", { name: label }));
}

const flush = () => act(async () => {
  await new Promise((r) => setTimeout(r, 0));
});

const latestButton = () => screen.queryByRole("button", { name: /Jump to latest/ });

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
