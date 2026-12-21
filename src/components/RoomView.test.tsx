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
const { lookups, windows, next, FakeWindow, msg, lenient } = vi.hoisted(() => {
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
  // Newer pages the next window will have; null: always more (it stays in history).
  const next: { forward: MatrixEvent[][] | null } = { forward: null };
  class FakeWindow {
    events: MatrixEvent[] = [];
    forward = next.forward;
    constructor() {
      windows.push(this);
    }
    async load(id: string) {
      this.events = [msg(`${id}`), msg(`${id}-next`)];
    }
    getEvents() {
      return this.events;
    }
    canPaginate(dir: string) {
      return dir === "f" && (this.forward === null || this.forward.length > 0);
    }
    async paginate(dir: string) {
      if (dir !== "f") return false;
      if (this.forward === null) return true;
      if (!this.forward.length) return false;
      this.events = [...this.events, ...this.forward.shift()!];
      return true;
    }
  }
  return { lookups, windows, next, FakeWindow, msg, lenient };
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
  getUnfilteredTimelineSet: () => ({}),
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
  next.forward = null;
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  Element.prototype.scrollTo = vi.fn() as never;
});
afterEach(cleanup);

function show() {
  render(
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

describe("jumping to a date", () => {
  it("lands on the message the lookup found, in history, with a way back", async () => {
    show();
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    expect(screen.getByText("$found")).toBeTruthy();
    expect(screen.queryByText("$live1")).toBeNull();
    expect(document.getElementById("evt-$found")!.scrollIntoView).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Jump to latest/ }));
    expect(screen.getByText("$live1")).toBeTruthy();
  });

  it("ignores a slow earlier jump once a later one (or Jump to latest) has happened", async () => {
    show();
    await jumpVia("Last month");
    await jumpVia("Last week");
    await act(async () => lookups[1].resolve("$week"));
    await flush();
    await act(async () => lookups[0].resolve("$month"));
    await flush();
    expect(screen.getByText("$week")).toBeTruthy();
    expect(screen.queryByText("$month")).toBeNull();

    await jumpVia("The beginning");
    fireEvent.click(screen.getByRole("button", { name: /Jump to latest/ }));
    await act(async () => lookups[2].resolve("$start"));
    await flush();
    expect(screen.queryByText("$start")).toBeNull();
    expect(screen.getByText("$live1")).toBeTruthy();
  });

  it("loads newer pages near the bottom, and returns to the live timeline once there are none", async () => {
    show();
    next.forward = [[msg("$later")]];
    await jumpVia("Last week");
    await act(async () => lookups[0].resolve("$found"));
    await flush();
    await flush();
    expect(windows[0].events.map((e) => e.getId())).toContain("$later");
    // jsdom's scroller sits at the bottom, so the next page loads by itself,
    // and with none left, the view is live again.
    expect(screen.getByText("$live1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Jump to latest/ })).toBeNull();
  });

  it("never sends a read receipt from history", async () => {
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
