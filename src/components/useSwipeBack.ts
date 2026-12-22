import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import { newTouch, touchClaimed } from "./gestureClaim";

/** How far a finger moves before the gesture is read as a swipe or a scroll. */
const DECIDE = 10;
/** Past this share of the width, letting go goes back. */
export const SWIPE_COMMIT = 0.33;
/** A flick this fast (px/ms) goes back even if short. */
const FLICK = 0.5;
/** A finger resting this long before lifting is no flick, however fast it moved before. */
const FLICK_STALE_MS = 80;
/** How long the pane takes to settle after letting go. */
export const SWIPE_SETTLE_MS = 200;

/** Whether this gesture should be left alone: typing, a player (its own seek bar), overlays, or something that scrolls sideways itself. */
function ownGesture(target: EventTarget | null, root: Element): boolean {
  let el = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  for (; el && el !== root; el = el.parentElement) {
    if (el.matches('audio, video, input, textarea, select, [contenteditable="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [aria-modal="true"]')) return true;
    const x = getComputedStyle(el).overflowX;
    if ((x === "auto" || x === "scroll") && el.scrollWidth > el.clientWidth) return true;
  }
  return false;
}

/**
 * Swipe right to go back, on touch screens: the pane follows the finger,
 * and letting go past a third of its width (or with a flick) slides it away
 * and calls `onBack`; otherwise it slides back. Vertical scrolling, and
 * sideways scrolling inside the pane (a code block), are left alone.
 * Spread `handlers` on the pane and give it `style`; `offset` is how far it
 * is out (null when at rest), for showing what's underneath.
 */
export function useSwipeBack(onBack: () => void, enabled: boolean) {
  const [offset, setOffset] = useState<number | null>(null);
  const [settling, setSettling] = useState(false);
  const g = useRef<{ id: number; x: number; y: number; t: number; lastX: number; lastT: number; v: number; swiping: boolean; width: number } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const back = useRef(onBack);
  back.current = onBack;
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    if (!enabled) {
      // Turned off (a wide screen, the room gone): a swipe in progress, or
      // one settling, is dropped and never goes back.
      window.clearTimeout(timer.current);
      g.current = null;
      setOffset(null);
      setSettling(false);
    }
  }, [enabled]);

  const settle = useCallback((goBack: boolean, width: number) => {
    setSettling(true);
    setOffset(goBack ? width : 0);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      setSettling(false);
      setOffset(null);
      if (goBack) back.current();
    }, SWIPE_SETTLE_MS);
  }, []);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent<HTMLElement>) => {
      if (!enabled || settling || e.pointerType !== "touch" || !e.isPrimary) return;
      newTouch();
      if (ownGesture(e.target, e.currentTarget)) return;
      g.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, lastX: e.clientX, lastT: e.timeStamp, v: 0, swiping: false, width: e.currentTarget.clientWidth || window.innerWidth };
    },
    [enabled, settling],
  );
  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    const s = g.current;
    if (!s || e.pointerId !== s.id) return;
    if (touchClaimed(s.id)) {
      // A press and hold took this touch (its menu is open): let it go.
      g.current = null;
      if (s.swiping) settle(false, s.width);
      return;
    }
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    if (!s.swiping) {
      if (Math.abs(dy) > DECIDE && Math.abs(dy) >= Math.abs(dx)) {
        g.current = null; // a scroll
        return;
      }
      if (dx > DECIDE && dx > 1.5 * Math.abs(dy)) {
        s.swiping = true;
        window.getSelection()?.removeAllRanges();
      } else if (dx < -DECIDE) {
        g.current = null;
        return;
      } else return;
    }
    const dt = e.timeStamp - s.lastT;
    if (dt > 0) s.v = (e.clientX - s.lastX) / dt;
    s.lastX = e.clientX;
    s.lastT = e.timeStamp;
    setOffset(Math.max(0, dx));
  }, [settle]);
  const end = useCallback(
    (e: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
      const s = g.current;
      if (!s || e.pointerId !== s.id) return;
      g.current = null;
      if (!s.swiping) return;
      const dx = Math.max(0, e.clientX - s.x);
      const flick = s.v > FLICK && e.timeStamp - s.lastT < FLICK_STALE_MS && dx > DECIDE * 3;
      settle(!cancelled && !touchClaimed(s.id) && (dx > s.width * SWIPE_COMMIT || flick), s.width);
    },
    [settle],
  );

  const style: CSSProperties | undefined =
    offset === null
      ? undefined
      : { transform: `translateX(${offset}px)`, transition: settling ? `transform ${SWIPE_SETTLE_MS}ms cubic-bezier(0.2, 0.8, 0.2, 1)` : "none" };
  return {
    offset,
    style,
    handlers: {
      onPointerDown,
      onPointerMove,
      onPointerUp: (e: ReactPointerEvent<HTMLElement>) => end(e, false),
      onPointerCancel: (e: ReactPointerEvent<HTMLElement>) => end(e, true),
    },
  };
}

/** Narrow screens show one pane at a time (see the 760px rule in app.css). */
export const NARROW = "(max-width: 760px)";

/** Whether a media query matches, following changes. */
export function useMedia(query: string): boolean {
  const get = () => typeof window.matchMedia === "function" && window.matchMedia(query).matches;
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const m = window.matchMedia(query);
    const on = () => setMatches(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, [query]);
  return matches;
}
