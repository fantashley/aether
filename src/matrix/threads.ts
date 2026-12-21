// Threads (m.thread), shown as Slack shows them: replies leave the room's
// timeline, a line under the root says how many there are, and the thread
// opens in a panel beside the room. The SDK files thread replies into each
// thread's own timeline when the client starts with thread support.
import { useEffect, useReducer } from "react";
import {
  EventStatus,
  NotificationCountType,
  RoomEvent,
  ThreadEvent,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type Thread,
  THREAD_RELATION_TYPE,
} from "matrix-js-sdk";
import { timelineKind } from "./events";
import { noteThreadEcho, threadEchoes } from "./threadEchoes";

/** Whether this client keeps threads apart (it started with thread support). */
export function threadsOn(client: MatrixClient): boolean {
  try {
    return client.supportsThreads();
  } catch {
    return false;
  }
}

/** The thread a message is a reply in (not a root's own thread), if any. */
export function threadIdOf(event: MatrixEvent): string | undefined {
  return event.threadRootId && !event.isThreadRoot ? event.threadRootId : undefined;
}

/** A sent message (not a reply in a thread) that a thread can start from, or continue. */
export function canReplyInThread(client: MatrixClient, event: MatrixEvent): boolean {
  const id = event.getId();
  return (
    threadsOn(client) &&
    !!id &&
    !id.startsWith("~") &&
    !event.status &&
    !event.isRedacted() &&
    !threadIdOf(event) &&
    timelineKind(event) === "message"
  );
}

export interface ThreadSummary {
  replies: number;
  /** When the latest reply was sent, if known. */
  lastTs?: number;
  /** People who replied, the latest first, up to three. */
  senders: string[];
}

/** What the line under a root shows. */
export function summarize(thread: Thread): ThreadSummary {
  const last = thread.replyToEvent ?? undefined;
  const senders: string[] = [];
  // The latest reply's sender first: the thread's own events may not all be
  // loaded yet, but the latest reply is always known.
  // Replies only: the thread's timeline also holds reactions and edits.
  const candidates = [last, ...[...thread.events].reverse()].filter((e) => isReply(e, thread.id));
  for (const e of candidates) {
    const s = e?.getSender();
    if (!e || !s || e.getId() === thread.id || senders.includes(s)) continue;
    senders.push(s);
    if (senders.length === 3) break;
  }
  return { replies: thread.length, lastTs: last && last.getId() !== thread.id ? last.getTs() : undefined, senders };
}

/** Unread replies in a thread: "highlight" (mentions you), "unread", or none. */
export function threadUnread(room: Room, threadId: string): "highlight" | "unread" | null {
  if (room.getThreadUnreadNotificationCount(threadId, NotificationCountType.Highlight) > 0) return "highlight";
  if (room.getThreadUnreadNotificationCount(threadId, NotificationCountType.Total) > 0) return "unread";
  return null;
}

/**
 * Re-renders whenever any of the room's threads changes: a new thread, a
 * reply, an edit or deletion, or its unread count. The room re-emits its
 * threads' events (the client doesn't), so it's the room that's watched.
 */
export function useRoomThreads(room: Room): number {
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const events = [
      ThreadEvent.New,
      ThreadEvent.Update,
      ThreadEvent.NewReply,
      ThreadEvent.Delete,
      RoomEvent.UnreadNotifications,
      RoomEvent.Receipt,
    ] as const;
    for (const e of events) room.on(e as ThreadEvent.Update, bump);
    const onEcho = (event: MatrixEvent) => noteThreadEcho(room, event);
    room.on(RoomEvent.LocalEchoUpdated, onEcho);
    return () => {
      for (const e of events) room.off(e as ThreadEvent.Update, bump);
      room.off(RoomEvent.LocalEchoUpdated, onEcho);
    };
  }, [room]);
  return version;
}

/**
 * A thread's messages as its panel shows them, re-rendered as they change
 * (new replies, edits, sending, decryption). Null until the thread exists:
 * a thread starts with its first reply.
 */
export function useThread(client: MatrixClient, room: Room, threadId: string): { thread: Thread | null; events: MatrixEvent[] } {
  useRoomThreads(room);
  const [, bump] = useReducer((n: number) => n + 1, 0);
  const thread = room.getThread(threadId);
  useEffect(() => {
    // Echoes first: a reply before its thread exists (the first one) too.
    const onEcho = (event: MatrixEvent, r: Room) => {
      if (r.roomId !== room.roomId) return;
      noteThreadEcho(room, event);
      bump();
    };
    client.on(RoomEvent.LocalEchoUpdated, onEcho);
    client.on(RoomEvent.Redaction, bump);
    // A thread appears with its first reply.
    room.on(ThreadEvent.New, bump);
    const cleanup = () => {
      client.off(RoomEvent.LocalEchoUpdated, onEcho);
      client.off(RoomEvent.Redaction, bump);
      room.off(ThreadEvent.New, bump);
    };
    if (!thread) return cleanup;
    const onTimeline = (_e: MatrixEvent, r: Room | undefined) => {
      if (!r || r.roomId === room.roomId) bump();
    };
    thread.on(RoomEvent.Timeline, onTimeline);
    thread.on(ThreadEvent.Update, bump);
    thread.on(RoomEvent.TimelineReset, bump);
    return () => {
      cleanup();
      thread.off(RoomEvent.Timeline, onTimeline);
      thread.off(ThreadEvent.Update, bump);
      thread.off(RoomEvent.TimelineReset, bump);
    };
  }, [client, room, thread]);
  const events = thread ? thread.events.filter((e) => e.getId() !== threadId && e.status !== EventStatus.CANCELLED) : [];
  // Then this thread's echoes, after what the thread holds (an echo once sent
  // can be in both until it's let go).
  const ids = new Set(events.map((e) => e.getId()));
  for (const e of threadEchoes(room, threadId)) if (!events.includes(e) && !ids.has(e.getId())) events.push(e);
  return { thread, events };
}

/** The newest confirmed event in a list: what a read receipt can point at. */
/** A reply in this thread, still standing (a deleted reply loses its thread relation). */
export function isReply(event: MatrixEvent | null | undefined, threadId: string): event is MatrixEvent {
  return !!event && !event.isRedacted() && event.isRelation(THREAD_RELATION_TYPE.name) && event.threadRootId === threadId;
}

/**
 * The newest sent reply in this thread: the one a receipt from the thread
 * goes on. Never a deleted reply, a deletion, an edit or a reaction: the SDK
 * puts a receipt for those in the room's own timeline, which would mark the
 * room's messages read.
 */
export function newestReply(events: MatrixEvent[], threadId: string): MatrixEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    const id = e.getId();
    if (id && !id.startsWith("~") && !e.status && isReply(e, threadId)) return e;
  }
  return undefined;
}

/**
 * Where a message is: the thread it's a reply in (null for the room's own
 * timeline), and when it was sent. From the message in memory, or else the
 * server's copy (its m.relates_to is never encrypted). Null if it can't be
 * fetched.
 */
export async function placeOf(client: MatrixClient, room: Room, eventId: string): Promise<{ threadId: string | null; ts: number } | null> {
  const known = room.findEventById(eventId);
  if (known) return { threadId: threadIdOf(known) ?? null, ts: known.getTs() };
  try {
    const raw = await client.fetchRoomEvent(room.roomId, eventId);
    const rel = (raw.content as { "m.relates_to"?: { rel_type?: string; event_id?: string } } | undefined)?.["m.relates_to"];
    const inThread = !!rel?.rel_type && THREAD_RELATION_TYPE.matches(rel.rel_type) && !!rel.event_id && rel.event_id !== eventId;
    return { threadId: inThread ? rel!.event_id! : null, ts: raw.origin_server_ts ?? 0 };
  } catch {
    return null;
  }
}

/** How many thread replies a date jump steps past before giving up. */
export const MAX_THREAD_SKIPS = 20;

/**
 * The first message in the room's own timeline from a date on: `find` gives
 * the first message of any kind from a time, which can be a thread reply,
 * and the room's timeline can't show that; step past each to the next.
 */
export async function mainTimelineAt(
  client: MatrixClient,
  room: Room,
  ts: number,
  find: (ts: number) => Promise<string | null>,
): Promise<string | null> {
  for (let skips = 0; skips <= MAX_THREAD_SKIPS; skips++) {
    const id = await find(ts);
    if (!id || !threadsOn(client)) return id;
    const place = await placeOf(client, room, id);
    if (!place?.threadId) return id;
    // Strictly later, or the same reply would come back.
    ts = Math.max(place.ts, ts) + 1;
  }
  return null;
}

// The thread whose latest replies are on screen now, if any: its new
// replies needn't notify. The thread panel says while it's showing them.
let onScreen: { roomId: string; threadId: string; atEnd(): boolean } | null = null;

/** While shown, a thread panel says which thread, and whether it's at its latest replies. Returns how to stop. */
export function showingThread(roomId: string, threadId: string, atEnd: () => boolean): () => void {
  const mine = { roomId, threadId, atEnd };
  onScreen = mine;
  return () => {
    if (onScreen === mine) onScreen = null;
  };
}

/** Whether this thread's latest replies are on screen (visibility and focus aside). */
export function viewingThread(roomId: string, threadId: string): boolean {
  return !!onScreen && onScreen.roomId === roomId && onScreen.threadId === threadId && onScreen.atEnd();
}
