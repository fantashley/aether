// A room's timeline as the room view reads it: the SDK's TimelineWindow
// (as Element does), plus whether it follows the live end.
import { Direction, RoomEvent, TimelineWindow, type MatrixClient, type Room } from "matrix-js-sdk";

/** Events a window holds at most; the SDK drops the far end beyond it. */
export const WINDOW_LIMIT = 2000;

export interface TimelineView {
  window: TimelineWindow;
  /**
   * At the live end, taking in new messages as they arrive. Set when the
   * window is made at the live end or pages up to it; cleared when it pages
   * back far enough to drop its newest events. Only a following view takes
   * in newer events by itself: otherwise it would undo paging back (or a
   * jump) by moving its full window forward again.
   */
  following: boolean;
  /** Takes the window's room listener off (the SDK never does). */
  dispose(): void;
}

/**
 * A window onto the room's timeline. TimelineWindow adds a listener to the
 * room in its constructor and never removes it; this notes which listener
 * that was, so `dispose` can.
 */
export function newView(client: MatrixClient, room: Room): TimelineView {
  const before = new Set(room.listeners(RoomEvent.Timeline));
  const window = new TimelineWindow(client, room.getUnfilteredTimelineSet(), { windowLimit: WINDOW_LIMIT });
  const added = room.listeners(RoomEvent.Timeline).filter((l) => !before.has(l));
  let disposed = false;
  return {
    window,
    following: false,
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const l of added) room.off(RoomEvent.Timeline, l as never);
    },
  };
}

/** A view at the live end, read at once. */
export function liveView(client: MatrixClient, room: Room): TimelineView {
  const v = newView(client, room);
  // Without an event, load() reads the live timeline synchronously.
  void v.window.load(undefined, 60);
  v.following = true;
  return v;
}

/** A following view takes in any newer events already loaded (new messages). */
export function catchUp(view: TimelineView): void {
  if (!view.following) return;
  for (let i = 0; i < 50 && view.window.extend(Direction.Forward, 100); i++);
}

function edges(w: TimelineWindow): { first?: string; last?: string; count: number } {
  const evs = w.getEvents();
  return { first: evs[0]?.getId(), last: evs[evs.length - 1]?.getId(), count: evs.length };
}

/** The forward pagination token of the stretch of timeline the window ends in. */
function forwardToken(room: Room, w: TimelineWindow): string | null {
  const last = edges(w).last;
  if (!last) return null;
  return room.getUnfilteredTimelineSet().getTimelineForEvent(last)?.getPaginationToken(Direction.Forward) ?? null;
}

/**
 * The result of moving a view a page:
 * - "moved": it shows something new;
 * - "end": there's nothing more that way;
 * - "caught-up" (forward only): the server says nothing follows, though the
 *   SDK keeps the token (it does, going forward, to recover from gaps): the
 *   history read is up to date, but the live end lies past a gap;
 * - "stalled": the SDK stopped asking after requests that brought nothing
 *   new (its token kept moving), though there may be more.
 */
export type PageResult = "moved" | "end" | "caught-up" | "stalled";

export async function pageView(room: Room, view: TimelineView, dir: Direction, size = 40): Promise<PageResult> {
  const w = view.window;
  if (!w.canPaginate(dir)) {
    // Nothing newer: at the live end, whatever was thought before.
    if (dir === Direction.Forward) view.following = true;
    return "end";
  }
  const before = edges(w);
  const tokenBefore = dir === Direction.Forward ? forwardToken(room, w) : null;
  const moved = await w.paginate(dir, size);
  const after = edges(w);
  const changed = after.first !== before.first || after.last !== before.last || after.count !== before.count;
  if (dir === Direction.Backward && before.last && !w.getEvents().some((e) => e.getId() === before.last)) {
    // Paging back dropped what was its newest event (the window's limit):
    // no longer at the live end. (A new message taken in meanwhile, or a
    // first page into an empty window, changes the last event without
    // dropping anything.)
    view.following = false;
  }
  if (dir === Direction.Forward && !w.canPaginate(Direction.Forward)) view.following = true;
  if (moved && changed) return "moved";
  if (!w.canPaginate(dir)) return changed ? "moved" : "end";
  if (dir === Direction.Forward && tokenBefore !== null && forwardToken(room, w) === tokenBefore) return "caught-up";
  return "stalled";
}
