import type { MatrixEvent, Room } from "matrix-js-sdk";
import { timelineKind } from "./events";

// With threads on, replies live only in their threads, never in the room's
// own timeline, so a busy thread would otherwise leave its room looking
// quiet. Only messages count: not reactions, state, or other event types.

type Thread = ReturnType<Room["getThreads"]>[number];

const isMessage = (e: MatrixEvent) => timelineKind(e) === "message";

/** A thread's newest reply that is a message, if any. */
function newestThreadMessage(thread: Thread): MatrixEvent | undefined {
  const isReply = (e: MatrixEvent | null | undefined): e is MatrixEvent => !!e && e.getId() !== thread.id && isMessage(e);
  // The SDK's newest reply (from the server's summary even when the thread
  // isn't loaded) may be some other kind of event; then look through what's loaded.
  const reply = thread.replyToEvent;
  if (isReply(reply)) return reply;
  const events = thread.liveTimeline?.getEvents?.() ?? [];
  for (let i = events.length - 1; i >= 0; i--) if (isReply(events[i])) return events[i];
  return undefined;
}

function threadReplies(room: Room): MatrixEvent[] {
  return (room.getThreads?.() ?? []).map(newestThreadMessage).filter((e): e is MatrixEvent => !!e);
}

/** The room's own newest message. */
function ownLatest(room: Room): MatrixEvent | undefined {
  const events = room.getLiveTimeline().getEvents();
  for (let i = events.length - 1; i >= 0; i--) if (isMessage(events[i])) return events[i];
  return undefined;
}

/** A room's newest message, in its own timeline or a thread, and whether it's a thread reply. */
export function latestMessage(room: Room): { last?: MatrixEvent; inThread: boolean } {
  let last = ownLatest(room);
  let inThread = false;
  for (const reply of threadReplies(room)) {
    if (!last || reply.getTs() > last.getTs()) {
      last = reply;
      inThread = true;
    }
  }
  return { last, inThread };
}

/**
 * When a room was last active, for ordering rooms: its newest message, in
 * its timeline or a thread. A room with no message loaded at all (one just
 * created or joined) goes by its last event of any kind instead.
 */
export function lastActive(room: Room): number {
  const { last } = latestMessage(room);
  return last ? last.getTs() : room.getLastActiveTimestamp();
}
