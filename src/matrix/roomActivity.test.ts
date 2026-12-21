import { describe, expect, it } from "vitest";
import { MatrixEvent, type Room } from "matrix-js-sdk";
import { lastActive, latestMessage } from "./roomActivity";

const msg = (id: string, ts: number, body = id) =>
  new MatrixEvent({ type: "m.room.message", event_id: id, room_id: "!r", sender: "@a:x", origin_server_ts: ts, content: { msgtype: "m.text", body } });
const reaction = (id: string, ts: number) =>
  new MatrixEvent({ type: "m.reaction", event_id: id, room_id: "!r", sender: "@a:x", origin_server_ts: ts, content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$m", key: "👍" } } });

function room(main: MatrixEvent[], threads: { id: string; reply: MatrixEvent | null; loaded?: MatrixEvent[] }[]) {
  return {
    getLiveTimeline: () => ({ getEvents: () => main }),
    getLastActiveTimestamp: () => (main.length ? main[main.length - 1].getTs() : Number.MIN_SAFE_INTEGER),
    getThreads: () => threads.map((t) => ({ id: t.id, replyToEvent: t.reply, liveTimeline: { getEvents: () => t.loaded ?? [] } })),
  } as unknown as Room;
}

describe("a room's latest activity", () => {
  it("counts a thread's newer reply, for the preview and the order", () => {
    const r = room([msg("$root", 100), msg("$m", 200)], [{ id: "$root", reply: msg("$t", 300, "in thread") }]);
    expect(latestMessage(r).last?.getId()).toBe("$t");
    expect(latestMessage(r).inThread).toBe(true);
    expect(lastActive(r)).toBe(300);
  });

  it("keeps the room's own message when it's newer than every thread reply", () => {
    const r = room([msg("$root", 100), msg("$m", 500)], [{ id: "$root", reply: msg("$t", 300) }]);
    expect(latestMessage(r)).toEqual({ last: r.getLiveTimeline().getEvents()[1], inThread: false });
    expect(lastActive(r)).toBe(500);
  });

  it("ignores a thread with no replies yet (only its root) and non-messages", () => {
    const root = msg("$root", 100);
    const r = room([root], [
      { id: "$root", reply: root },
      { id: "$other", reply: reaction("$re", 900) },
      { id: "$empty", reply: null },
    ]);
    expect(latestMessage(r)).toEqual({ last: root, inThread: false });
    expect(lastActive(r)).toBe(100);
  });

  it("shows a thread reply in a room whose own timeline has no message", () => {
    const r = room([], [{ id: "$root", reply: msg("$t", 300) }]);
    expect(latestMessage(r).last?.getId()).toBe("$t");
    expect(lastActive(r)).toBe(300);
  });

  it("when a thread's newest reply isn't a message, falls back to its newest one that is", () => {
    const root = msg("$root", 50);
    const poll = new MatrixEvent({ type: "org.matrix.msc3381.poll.start", event_id: "$poll", room_id: "!r", sender: "@a:x", origin_server_ts: 400, content: {} });
    const r = room([root, msg("$m", 100)], [{ id: "$root", reply: poll, loaded: [root, msg("$t", 300), poll] }]);
    expect(latestMessage(r).last?.getId()).toBe("$t");
    expect(lastActive(r)).toBe(300);
  });

  it("goes by messages only: a trailing reaction doesn't outrank a thread reply", () => {
    const quiet = room([msg("$m", 100), reaction("$re", 900)], []);
    const busy = room([msg("$root", 50)], [{ id: "$root", reply: msg("$t", 300) }]);
    expect(lastActive(quiet)).toBe(100);
    expect(lastActive(busy)).toBeGreaterThan(lastActive(quiet));
  });

  it("orders a room with no messages yet by its last event of any kind", () => {
    const created = room([reaction("$state", 700)], []);
    expect(lastActive(created)).toBe(700);
  });
});

