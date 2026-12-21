import { describe, expect, it } from "vitest";
import { EventEmitter } from "events";
import { EventStatus, MatrixEvent, NotificationCountType, Room, type MatrixClient, type Thread } from "matrix-js-sdk";
import { MAX_THREAD_SKIPS, canReplyInThread, mainTimelineAt, newestReply, placeOf, summarize, threadIdOf, threadUnread, threadsOn } from "./threads";
import { vi } from "vitest";
import { noteThreadEcho, threadEchoes } from "./threadEchoes";
import { failedEdits } from "./events";

function message(id: string, extra: { sender?: string; ts?: number; thread?: string; type?: string; content?: object } = {}) {
  const relates = extra.thread ? { "m.relates_to": { rel_type: "m.thread", event_id: extra.thread, is_falling_back: true } } : {};
  return new MatrixEvent({
    type: extra.type ?? "m.room.message",
    content: { msgtype: "m.text", body: id, ...relates, ...extra.content },
    sender: extra.sender ?? "@a:hs",
    event_id: id,
    room_id: "!r:hs",
    origin_server_ts: extra.ts ?? 1000,
  });
}
const withThreads = { supportsThreads: () => true } as unknown as MatrixClient;

describe("thread helpers", () => {
  it("knows whether threads are kept apart", () => {
    expect(threadsOn(withThreads)).toBe(true);
    expect(threadsOn({ supportsThreads: () => false } as unknown as MatrixClient)).toBe(false);
    expect(threadsOn({} as MatrixClient)).toBe(false);
  });

  it("finds the thread a reply is in, not a root's own", () => {
    expect(threadIdOf(message("$r", { thread: "$root" }))).toBe("$root");
    expect(threadIdOf(message("$plain"))).toBeUndefined();
  });

  it("offers a thread only on sent messages outside threads, with threads on", () => {
    expect(canReplyInThread(withThreads, message("$m"))).toBe(true);
    expect(canReplyInThread({ supportsThreads: () => false } as unknown as MatrixClient, message("$m"))).toBe(false);
    expect(canReplyInThread(withThreads, message("$r", { thread: "$root" }))).toBe(false);
    expect(canReplyInThread(withThreads, message("~local"))).toBe(false);
    const sending = message("$s");
    sending.setStatus(EventStatus.SENDING);
    expect(canReplyInThread(withThreads, sending)).toBe(false);
    expect(canReplyInThread(withThreads, message("$state", { type: "m.room.topic", content: { topic: "x" } }))).toBe(false);
  });

  it("sums up a thread: replies, the latest first among repliers, and when last", () => {
    const reaction = new MatrixEvent({
      type: "m.reaction",
      content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$1", key: "👍" } },
      sender: "@d:hs",
      event_id: "$like",
      room_id: "!r:hs",
    });
    const events = [
      message("$root"),
      message("$1", { sender: "@b:hs", ts: 10, thread: "$root" }),
      message("$2", { sender: "@c:hs", ts: 20, thread: "$root" }),
      message("$3", { sender: "@b:hs", ts: 30, thread: "$root" }),
      // Someone who only reacted isn't a replier.
      reaction,
    ];
    const thread = { id: "$root", length: 3, replyToEvent: events[3], events } as unknown as Thread;
    expect(summarize(thread)).toEqual({ replies: 3, lastTs: 30, senders: ["@b:hs", "@c:hs"] });
  });

  it("counts the latest reply's sender even when the replies aren't loaded", () => {
    const thread = { id: "$root", length: 12, replyToEvent: message("$12", { sender: "@d:hs", ts: 99, thread: "$root" }), events: [] } as unknown as Thread;
    expect(summarize(thread)).toEqual({ replies: 12, lastTs: 99, senders: ["@d:hs"] });
  });

  it("tells a mention from other unread replies", () => {
    const room = (h: number, t: number) =>
      ({ getThreadUnreadNotificationCount: (_id: string, type: NotificationCountType) => (type === NotificationCountType.Highlight ? h : t) }) as unknown as Room;
    expect(threadUnread(room(1, 2), "$root")).toBe("highlight");
    expect(threadUnread(room(0, 2), "$root")).toBe("unread");
    expect(threadUnread(room(0, 0), "$root")).toBeNull();
  });

  it("puts a thread's receipt only on a standing reply in it", () => {
    const reply = (id: string) => message(id, { thread: "$root" });
    const pending = reply("$p");
    pending.setStatus(EventStatus.SENDING);
    expect(newestReply([message("$root"), reply("$a"), reply("$b"), pending, reply("~x")], "$root")?.getId()).toBe("$b");
    // A deleted latest reply: its thread relation is gone, so a receipt on it would be the room's.
    const deleted = reply("$deleted");
    deleted.makeRedacted(new MatrixEvent({ type: "m.room.redaction", redacts: "$deleted", content: {}, event_id: "$red", sender: "@a:hs", room_id: "!r:hs" }), {} as never);
    expect(newestReply([reply("$a"), deleted], "$root")?.getId()).toBe("$a");
    // A deletion at the end, and another thread's reply.
    const deletion = new MatrixEvent({ type: "m.room.redaction", redacts: "$x", content: {}, event_id: "$del", sender: "@a:hs", room_id: "!r:hs" });
    expect(newestReply([reply("$a"), message("$other", { thread: "$elsewhere" }), deletion], "$root")?.getId()).toBe("$a");
    expect(newestReply([], "$root")).toBeUndefined();
  });
});

// A real room, so pending events are routed as the SDK routes them.
function realRoom(threads = true) {
  const client = Object.assign(new EventEmitter(), {
    supportsThreads: () => threads,
    getUserId: () => "@me:hs",
    isInitialSyncComplete: () => true,
    getEventMapper: () => (e: object) => new MatrixEvent(e as never),
    canSupport: new Map(),
    decryptEventIfNeeded: async () => {},
  }) as unknown as MatrixClient;
  const room = new Room("!r:hs", client, "@me:hs");
  return room;
}
function echo(room: Room, txn: string, content: object, ts = 5) {
  const e = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: txn, ...content }, sender: "@me:hs", event_id: `~!r:hs:${txn}`, room_id: "!r:hs", origin_server_ts: ts });
  e.setStatus(EventStatus.SENDING);
  room.addPendingEvent(e, txn);
  noteThreadEcho(room, e);
  return e;
}
const inThread = { "m.relates_to": { rel_type: "m.thread", event_id: "$root", is_falling_back: true } };

describe("a thread's local echoes", () => {
  it("are held for the thread while sending or failed, though the SDK keeps them in no timeline", () => {
    const room = realRoom();
    room.addLiveEvents([message("$root", { sender: "@me:hs" })], { addToState: false });
    // The thread's first reply: no thread exists yet.
    const first = echo(room, "t1", inThread);
    expect(room.getLiveTimeline().getEvents().map((e) => e.getId())).toEqual(["$root"]);
    expect(room.getThread("$root")).toBeNull();
    expect(threadEchoes(room, "$root")).toEqual([first]);
    first.setStatus(EventStatus.NOT_SENT);
    expect(threadEchoes(room, "$root")).toEqual([first]);
    expect(threadEchoes(room, "$elsewhere")).toEqual([]);
    // Sent, or discarded: let go.
    first.setStatus(null);
    expect(threadEchoes(room, "$root")).toEqual([]);
    const second = echo(room, "t2", inThread);
    second.setStatus(EventStatus.CANCELLED);
    expect(threadEchoes(room, "$root")).toEqual([]);
  });

  it("leave out messages to the room itself", () => {
    const room = realRoom();
    const plain = echo(room, "t1", {});
    expect(room.getLiveTimeline().getEvents()).toContain(plain);
    expect(threadEchoes(room, "$root")).toEqual([]);
  });

  it("let a failed edit of a thread reply be retried", async () => {
    const room = realRoom();
    const reply = message("$reply", { sender: "@me:hs", thread: "$root" });
    room.addLiveEvents([message("$root", { sender: "@me:hs" }), reply], { addToState: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(room.getThread("$root")).not.toBeNull();
    const edit = echo(room, "t1", { body: "* x", "m.new_content": { msgtype: "m.text", body: "x" }, "m.relates_to": { rel_type: "m.replace", event_id: "$reply" } });
    edit.setStatus(EventStatus.NOT_SENT);
    expect(failedEdits(room, room.findEventById("$reply")!)).toEqual({ retry: edit, stale: [] });
  });

  const editOf = (id: string) => ({ body: "* x", "m.new_content": { msgtype: "m.text", body: "x" }, "m.relates_to": { rel_type: "m.replace", event_id: id } });
  const sentEdit = (id: string, ts: number) =>
    new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", ...editOf("$reply") }, sender: "@me:hs", event_id: id, room_id: "!r:hs", origin_server_ts: ts });

  it("let a failed edit go once a later edit was sent, from here or elsewhere", async () => {
    const room = realRoom();
    room.addLiveEvents([message("$root", { sender: "@me:hs", ts: 1 }), message("$reply", { sender: "@me:hs", thread: "$root", ts: 2 })], { addToState: false });
    await new Promise((r) => setTimeout(r, 0));
    const failed = echo(room, "t1", editOf("$reply"), 10);
    failed.setStatus(EventStatus.NOT_SENT);
    // Then edited again, successfully, on another device.
    room.addLiveEvents([sentEdit("$later", 20)], { addToState: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(failedEdits(room, room.findEventById("$reply")!)).toEqual({ retry: null, stale: [failed] });
  });

  it("keep a failed edit retryable after an earlier sent one", async () => {
    const room = realRoom();
    room.addLiveEvents(
      [message("$root", { sender: "@me:hs", ts: 1 }), message("$reply", { sender: "@me:hs", thread: "$root", ts: 2 }), sentEdit("$earlier", 5)],
      { addToState: false },
    );
    await new Promise((r) => setTimeout(r, 0));
    const failed = echo(room, "t1", editOf("$reply"), 10);
    failed.setStatus(EventStatus.NOT_SENT);
    expect(failedEdits(room, room.findEventById("$reply")!)).toEqual({ retry: failed, stale: [] });
  });

  it("with threads off, are where the SDK keeps them: the room's timeline", () => {
    const room = realRoom(false);
    room.addLiveEvents([message("$root", { sender: "@me:hs", ts: 1 }), message("$reply", { sender: "@me:hs", thread: "$root", ts: 2 })], { addToState: false });
    const failed = echo(room, "t1", editOf("$reply"), 10);
    failed.setStatus(EventStatus.NOT_SENT);
    expect(room.getLiveTimeline().getEvents()).toContain(failed);
    expect(threadEchoes(room, "$root")).toEqual([]);
    expect(failedEdits(room, room.findEventById("$reply")!)).toEqual({ retry: failed, stale: [] });
  });
});

describe("where a message is", () => {
  const roomWith = (known: MatrixEvent[] = []) => ({ roomId: "!r:hs", findEventById: (id: string) => known.find((e) => e.getId() === id) }) as unknown as Room;
  it("knows a reply's thread from memory, or from the server's copy", async () => {
    const fetchRoomEvent = vi.fn(async (_r: string, id: string) =>
      id === "$far"
        ? { event_id: "$far", origin_server_ts: 77, content: { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } } }
        : { event_id: id, origin_server_ts: 88, content: { body: "plain" } },
    );
    const client = { fetchRoomEvent } as unknown as MatrixClient;
    expect(await placeOf(client, roomWith([message("$near", { thread: "$root", ts: 5 })]), "$near")).toEqual({ threadId: "$root", ts: 5 });
    expect(fetchRoomEvent).not.toHaveBeenCalled();
    expect(await placeOf(client, roomWith(), "$far")).toEqual({ threadId: "$root", ts: 77 });
    expect(await placeOf(client, roomWith(), "$main")).toEqual({ threadId: null, ts: 88 });
    const failing = { fetchRoomEvent: async () => Promise.reject(new Error("404")) } as unknown as MatrixClient;
    expect(await placeOf(failing, roomWith(), "$gone")).toBeNull();
  });

  it("jumps to a date in the room's own timeline, stepping past thread replies", async () => {
    // The server's answer for 100 is a reply sent at 10 (clocks differ): never step backwards.
    const at: Record<number, string> = { 100: "$r1", 101: "$r2", 102: "$main" };
    const known = [message("$r1", { thread: "$root", ts: 10 }), message("$r2", { thread: "$root", ts: 20 }), message("$main", { ts: 30 })];
    const find = vi.fn(async (ts: number) => at[ts] ?? null);
    expect(await mainTimelineAt(withThreads, roomWith(known), 100, find)).toBe("$main");
    expect(find.mock.calls.map(([t]) => t)).toEqual([100, 101, 102]);
    // With threads off, the first answer stands.
    const off = { supportsThreads: () => false } as unknown as MatrixClient;
    expect(await mainTimelineAt(off, roomWith(known), 100, find)).toBe("$r1");
  });

  it("gives up after stepping past many replies", async () => {
    let n = 0;
    const known: MatrixEvent[] = [];
    const find = async (ts: number) => {
      const id = `$r${n++}`;
      known.push(message(id, { thread: "$root", ts }));
      return id;
    };
    expect(await mainTimelineAt(withThreads, roomWith(known), 1, find)).toBeNull();
    expect(n).toBe(MAX_THREAD_SKIPS + 1);
  });
});
