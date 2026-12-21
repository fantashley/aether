import { describe, expect, it, vi } from "vitest";
import { Direction, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { eventAt, landingIndex, presets, startOfDay } from "./jump";

const ev = (id: string, ts: number) => ({ getId: () => id, getTs: () => ts }) as unknown as MatrixEvent;

function fakeRoom(pages: MatrixEvent[][]) {
  // pages[0] is loaded; each scrollback prepends the next page.
  let loaded = [...pages[0]];
  let next = 1;
  const live = {
    getEvents: () => loaded,
    getPaginationToken: (d: Direction) => (d === Direction.Backward && next < pages.length ? "t" : null),
  };
  const room = { roomId: "!r", getLiveTimeline: () => live } as unknown as Room;
  const scrollback = vi.fn(async () => {
    loaded = [...pages[next++], ...loaded];
  });
  return { room, scrollback };
}

describe("eventAt", () => {
  it("asks the server for the first event on or after the date", async () => {
    const timestampToEvent = vi.fn(async () => ({ event_id: "$e", origin_server_ts: 5 }));
    const client = { timestampToEvent } as unknown as MatrixClient;
    expect(await eventAt(client, { roomId: "!r" } as Room, 1000)).toBe("$e");
    expect(timestampToEvent).toHaveBeenCalledWith("!r", 1000, Direction.Forward);
  });

  it("gives null when nothing is that recent", async () => {
    const client = { timestampToEvent: async () => Promise.reject({ errcode: "M_NOT_FOUND", httpStatus: 404 }) } as unknown as MatrixClient;
    expect(await eventAt(client, { roomId: "!r" } as Room, 1000)).toBeNull();
  });

  it("reads back through history where the server can't look dates up", async () => {
    const { room, scrollback } = fakeRoom([[ev("$c", 300), ev("$d", 400)], [ev("$b", 200)], [ev("$a", 100)], [ev("$z", 50)]]);
    const client = { timestampToEvent: async () => Promise.reject({ errcode: "M_UNRECOGNIZED", httpStatus: 400 }), scrollback } as unknown as MatrixClient;
    expect(await eventAt(client, room, 150)).toBe("$b");
    // It stops once it has read back past the date.
    expect(scrollback).toHaveBeenCalledTimes(2);
  });

  it("passes other errors on", async () => {
    const client = { timestampToEvent: async () => Promise.reject({ errcode: "M_FORBIDDEN", httpStatus: 403 }) } as unknown as MatrixClient;
    await expect(eventAt(client, { roomId: "!r" } as Room, 1)).rejects.toMatchObject({ errcode: "M_FORBIDDEN" });
  });
});

describe("landingIndex", () => {
  const e = (id: string, kind: string) => ({ getId: () => id, kind }) as unknown as MatrixEvent & { kind: string };
  const isMessage = (x: MatrixEvent) => (x as MatrixEvent & { kind: string }).kind === "message";
  const events = [e("$old", "message"), e("$target", "state"), e("$hidden", "hidden"), e("$first", "message"), e("$next", "message")];
  it("lands on the first message at or after the target, skipping state and hidden events", () => {
    expect(landingIndex(events, "$target", isMessage)).toBe(3);
    expect(landingIndex(events, "$next", isMessage)).toBe(4);
  });
  it("waits while the target isn't loaded, or no message follows it yet", () => {
    expect(landingIndex(events, "$missing", isMessage)).toBe(-1);
    expect(landingIndex(events.slice(0, 3), "$target", isMessage)).toBe(-1);
  });
});

describe("presets", () => {
  it("use the calendar: a month before March 31 is the last of February", () => {
    const [, month] = presets(new Date(2027, 2, 31, 9).getTime());
    expect(month.ts).toBe(new Date(2027, 1, 28).getTime());
  });

  it("are the start of the day a week and a month ago, and the beginning", () => {
    const now = new Date(2026, 11, 20, 15, 30).getTime();
    expect(presets(now)).toEqual([
      { label: "Last week", ts: new Date(2026, 11, 13).getTime() },
      { label: "Last month", ts: new Date(2026, 10, 20).getTime() },
      { label: "The beginning", ts: 0 },
    ]);
    expect(startOfDay(now)).toBe(new Date(2026, 11, 20).getTime());
  });
});
