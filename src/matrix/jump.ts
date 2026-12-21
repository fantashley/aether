// Jumping to a date in a room's history.
import { Direction, type MatrixClient, type MatrixError, type MatrixEvent, type Room } from "matrix-js-sdk";

/** Local midnight at the start of `ts`'s day. */
export function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * The presets a jump menu offers, as timestamps: the start of the day a
 * week and a month before `now` (by the local calendar, so daylight saving
 * doesn't shift the day; a month before March 31 is the last of February),
 * and the beginning.
 */
export function presets(now = Date.now()): { label: string; ts: number }[] {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  const lastOfPrevMonth = new Date(y, m, 0).getDate();
  return [
    { label: "Last week", ts: new Date(y, m, day - 7).getTime() },
    { label: "Last month", ts: new Date(y, m - 1, Math.min(day, lastOfPrevMonth)).getTime() },
    { label: "The beginning", ts: 0 },
  ];
}

/**
 * Where a jump lands among `events`: the first message (a row that's
 * shown and isn't a state line) at or after the target event. -1 while the
 * target isn't among them, or no such message follows it yet.
 */
export function landingIndex(events: readonly MatrixEvent[], targetId: string, isMessage: (e: MatrixEvent) => boolean): number {
  const from = events.findIndex((e) => e.getId() === targetId);
  if (from < 0) return -1;
  for (let i = from; i < events.length; i++) if (isMessage(events[i])) return i;
  return -1;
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

