import { useEffect, useMemo, useRef, useState } from "react";
import { ClientEvent, ReceiptType, SyncState, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useFresh } from "./freshness";

/**
 * What was unread at some moment: all after the furthest of `after` that's
 * loaded, up to `upTo`, the newest event then. With `by`, only what had been
 * sent by then, by how long ago the server says that was (so the clocks
 * needn't agree): a sync needn't bring things in the order they were sent.
 */
interface Stretch {
  after: string[];
  upTo: string | null;
  by?: number;
}

/** How long after coming back a sync may still tell of what was sent before (a device waking up reconnects first). */
const WAKING_MS = 30_000;

/**
 * The events your read receipts are at, public and private: you've read up
 * to the further one. `confirmed`: only receipts the server has, not ones
 * just sent; `sent`: where this view sent a public one to, which doesn't count.
 */
export function readMarks(room: Room, me: string, confirmed = false, sent?: ReadonlySet<string>): string[] {
  const [open, hidden] = [ReceiptType.Read, ReceiptType.ReadPrivate].map((type) => room.getReadReceiptForUserId(me, confirmed, type)?.eventId);
  return [open && !sent?.has(open) ? open : null, hidden].filter((id) => !!id) as string[];
}

/** How many of `events` come up to and including `id`; 0 if that can't be told. */
export function countTo(room: Room, events: MatrixEvent[], id: string): number {
  const at = events.findIndex((e) => e.getId() === id);
  if (at >= 0) return at + 1;
  // A reply in a thread isn't among these: go by its time. (If even the
  // first of these is after it, there may be earlier ones.) What a thread is
  // on would be among them.
  const reply = room.findEventById(id);
  if (!reply?.threadRootId || reply.threadRootId === id) return 0;
  const after = events.findIndex((e) => e.getTs() > reply.getTs());
  return after < 0 ? events.length : after;
}

/**
 * The first message in the stretch that's news, or null if there's none, or
 * where it starts isn't in `events`, which has no gaps but may be a part of
 * history.
 */
function firstIn(room: Room, events: MatrixEvent[], { after, upTo, by }: Stretch, isNews: (event: MatrixEvent) => boolean): string | null {
  if (!upTo) return null;
  const marks = after.map((id) => ({ id, count: countTo(room, events, id) }));
  const start = marks.reduce<(typeof marks)[number] | null>((a, b) => (b.count > (a?.count ?? 0) ? b : a), null);
  if (!start) return null;
  let end = events.findIndex((e) => e.getId() === upTo) + 1;
  if (!end) {
    // It ends after these. You may have read further than these go, too.
    const readOn = marks.some(({ id, count }) => !count && (room.compareEventOrdering(id, start.id) ?? 1) > 0);
    if (readOn) return null;
    end = events.length;
  }
  return events.slice(start.count, end).find((e) => isNews(e) && (by === undefined || e.localTimestamp <= by))?.getId() ?? null;
}

/**
 * The message the "New" line goes above: the first that was unread when the
 * room was opened or, once you've been away from the window, the first that
 * came in meanwhile. Nothing that comes in while you're looking gets a line.
 * `isNews`: whether an event is a message shown, from someone else. `onSent`
 * is to be told of each read receipt sent from here. Call this before the
 * effect that sends them: on coming back, where you had read to is looked up
 * first.
 */
export function useUnreadLine(client: MatrixClient, room: Room, events: MatrixEvent[], isNews: (event: MatrixEvent) => boolean): { lineId: string | null; onSent(eventId: string): void } {
  const me = client.getUserId()!;
  const fresh = useFresh(client, room.roomId);
  const live = () => room.getLiveTimeline().getEvents();
  const newest = () => [...live()].reverse().find((e) => e.getId() && !e.status)?.getId() ?? null;
  const news = useRef(isNews);
  news.current = isNews;

  const [unread, setUnread] = useState<Stretch>(() => ({ after: readMarks(room, me), upTo: newest() }));
  const lineId = useMemo(() => firstIn(room, events, unread, isNews), [room, events, unread, isNews]);

  const sent = useRef(new Set<string>());
  const [onSent] = useState(() => (id: string) => void sent.current.add(id));

  // Opened on the saved copy: all that comes in until it has caught up was
  // unread too, unless you'd read further on another device.
  const caughtUp = useRef(fresh);
  useEffect(() => {
    if (!fresh || caughtUp.current) return;
    caughtUp.current = true;
    setUnread((u) => ({ after: [...u.after, ...readMarks(room, me, true, sent.current)], upTo: newest() }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on catching up
  }, [fresh]);

  useEffect(() => {
    const here = () => document.visibilityState === "visible" && document.hasFocus();
    const move = (to: Stretch) => {
      const any = !!firstIn(room, live(), to, news.current);
      if (any) setUnread(to);
      return any;
    };
    // The newest event when the window was left, while it is.
    let left: { newest: string | null } | null = here() ? null : { newest: newest() };
    // Back, with nothing new yet: a device that slept is told only once it has reconnected.
    let back: { after: string[]; at: number } | null = null;
    const onChange = () => {
      if (!here()) {
        left ??= { newest: newest() };
        back = null;
        return;
      }
      if (!left) return;
      const after = [...(left.newest ? [left.newest] : []), ...readMarks(room, me)];
      left = null;
      back = move({ after, upTo: newest() }) ? null : { after, at: Date.now() };
    };
    const onSync = (state: SyncState) => {
      if (!back || (state !== SyncState.Syncing && state !== SyncState.Prepared)) return;
      const { after, at } = back;
      if (move({ after: [...after, ...readMarks(room, me, true, sent.current)], upTo: newest(), by: at }) || Date.now() - at > WAKING_MS) back = null;
    };
    window.addEventListener("focus", onChange);
    window.addEventListener("blur", onChange);
    document.addEventListener("visibilitychange", onChange);
    client.on(ClientEvent.Sync, onSync);
    return () => {
      window.removeEventListener("focus", onChange);
      window.removeEventListener("blur", onChange);
      document.removeEventListener("visibilitychange", onChange);
      client.off(ClientEvent.Sync, onSync);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- live() and newest() only read the room
  }, [client, room, me]);

  return { lineId, onSent };
}
