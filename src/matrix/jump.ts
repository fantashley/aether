// Jumping to a date in a room's history.
import { Direction, type EventTimeline, type MatrixClient, type MatrixError, type Room } from "matrix-js-sdk";

const DAY = 86_400_000;

/** Local midnight at the start of `ts`'s day. */
export function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** The presets a jump menu offers, as timestamps (relative to `now`). */
export function presets(now = Date.now()): { label: string; ts: number }[] {
  return [
    { label: "Last week", ts: startOfDay(now - 7 * DAY) },
    { label: "Last month", ts: startOfDay(new Date(now).setMonth(new Date(now).getMonth() - 1)) },
    { label: "The beginning", ts: 0 },
  ];
}

/** Pages of history to read back at most, where the server can't look a date up. */
const MAX_FALLBACK_PAGES = 25;

const unsupported = (err: unknown) => {
  const e = err as MatrixError;
  return e?.errcode === "M_UNRECOGNIZED" || e?.httpStatus === 404 || e?.httpStatus === 405;
};

/**
 * The first event on or after `ts`, or null if there's none (the date is
 * after the latest message). Asks the server (timestamp_to_event, Matrix
 * 1.6); where it can't, reads back through the loaded history instead.
 */
export async function eventAt(client: MatrixClient, room: Room, ts: number): Promise<string | null> {
  try {
    const res = await client.timestampToEvent(room.roomId, ts, Direction.Forward);
    return res.event_id;
  } catch (err) {
    if ((err as MatrixError)?.errcode === "M_NOT_FOUND") return null;
    if (!unsupported(err)) throw err;
  }
  const live = room.getLiveTimeline();
  for (let page = 0; page < MAX_FALLBACK_PAGES; page++) {
    const first = live.getEvents()[0];
    if ((first && first.getTs() <= ts) || live.getPaginationToken(Direction.Backward) === null) break;
    await client.scrollback(room, 100);
  }
  const hit = live.getEvents().find((e) => e.getTs() >= ts && e.getId() && !e.getId()!.startsWith("~"));
  return hit?.getId() ?? null;
}

/** The stretch of history around an event, loaded from the server if needed (the live timeline if it's there). */
export async function timelineAround(client: MatrixClient, room: Room, eventId: string): Promise<EventTimeline | null> {
  return client.getEventTimeline(room.getUnfilteredTimelineSet(), eventId);
}
