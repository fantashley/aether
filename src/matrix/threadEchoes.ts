import { EventStatus, type MatrixEvent, type Room } from "matrix-js-sdk";

/**
 * Local echoes that belong only in a thread: replies, and edits of replies,
 * still sending or failed. With the client's (default) chronological
 * ordering the SDK puts a pending event only in the room's own timeline
 * sets, which turn these away, and a thread doesn't take in its own echoes:
 * without this record a failed reply, or a failed edit of one, would be
 * held nowhere it can be seen, retried or discarded.
 */
const echoes = new WeakMap<Room, Map<MatrixEvent, string>>();

/** Note a local echo, if it belongs only in a thread. Call on every RoomEvent.LocalEchoUpdated. */
export function noteThreadEcho(room: Room, event: MatrixEvent): void {
  let held = echoes.get(room);
  if (held?.has(event)) return;
  if (!event.status || event.status === EventStatus.CANCELLED) return;
  const where = room.eventShouldLiveIn(event);
  if (where.shouldLiveInRoom || !where.threadId) return;
  if (!held) echoes.set(room, (held = new Map()));
  held.set(event, where.threadId);
}

/** A thread's local echoes still sending or failed, oldest first. Sent and cancelled ones are let go. */
export function threadEchoes(room: Room, threadId: string): MatrixEvent[] {
  const held = echoes.get(room);
  if (!held) return [];
  const out: MatrixEvent[] = [];
  for (const [event, id] of held) {
    if (!event.status || event.status === EventStatus.CANCELLED) held.delete(event);
    else if (id === threadId) out.push(event);
  }
  return out;
}
