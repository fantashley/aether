import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { claimTouch } from "./gestureClaim";

/** How long a touch must rest before it counts as a press and hold. */
export const LONG_PRESS_MS = 500;
/** How far a finger may drift (scrolling, say) before it's no longer a hold. */
const SLOP = 10;

/**
 * Press and hold, for touch only (a mouse has hover and right-click). Fires
 * `onLongPress` with the touch point once a finger has rested
 * LONG_PRESS_MS without moving away; lifting, moving or scrolling first
 * cancels it. Spread the returned handlers on the element.
 */
export function useLongPress(onLongPress: (at: { x: number; y: number }) => void) {
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const fired = useRef(false);
  const cancel = useCallback(() => {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  }, []);
  // During a touch on the element (and a moment after), the browser's own
  // long-press menu event is taken first, before anything else sees it: so
  // it neither shows the system menu nor reads to our menu, open by then,
  // as a press outside it.
  const swallow = useRef<{ el: Element; off(): void; timer?: number } | null>(null);
  const stopSwallowing = useCallback(() => {
    swallow.current?.off();
    swallow.current = null;
  }, []);
  const swallowFor = useCallback(
    (el: Element) => {
      stopSwallowing();
      const onMenu = (e: Event) => {
        if (!el.contains(e.target as Node)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      document.addEventListener("contextmenu", onMenu, true);
      const s: NonNullable<typeof swallow.current> = {
        el,
        off: () => {
          window.clearTimeout(s.timer);
          document.removeEventListener("contextmenu", onMenu, true);
        },
      };
      swallow.current = s;
    },
    [stopSwallowing],
  );
  const release = useCallback(() => {
    cancel();
    const s = swallow.current;
    if (s && s.timer === undefined) s.timer = window.setTimeout(stopSwallowing, 400);
  }, [cancel, stopSwallowing]);
  useEffect(
    () => () => {
      cancel();
      stopSwallowing();
    },
    [cancel, stopSwallowing],
  );

  const onPointerDown = useCallback(
    (e: ReactPointerEvent) => {
      fired.current = false;
      if (e.pointerType !== "touch" || !e.isPrimary) return;
      // Only on the element's own content: not on overlays, whether React
      // renders them elsewhere in the page (a picker) or inside it (the
      // image viewer, a dialog), though their events pass up through it.
      const el = e.currentTarget as Element;
      if (!ownContent(el, e.target)) return;
      cancel();
      swallowFor(el);
      const x = e.clientX;
      const y = e.clientY;
      const id = e.pointerId;
      const timer = window.setTimeout(() => {
        press.current = null;
        fired.current = true;
        claimTouch(id);
        onLongPress({ x, y });
      }, LONG_PRESS_MS);
      press.current = { x, y, timer };
    },
    [cancel, swallowFor, onLongPress],
  );
  const onPointerMove = useCallback(
    (e: ReactPointerEvent) => {
      const p = press.current;
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) cancel();
    },
    [cancel],
  );
  // The tap that ends a hold isn't also a click on what's under it.
  // A click from the keyboard (detail 0: Enter or Space) is never that tap,
  // even when the browser sent no click after the hold.
  const onClickCapture = useCallback((e: { preventDefault(): void; stopPropagation(): void; target: EventTarget; currentTarget: EventTarget; detail?: number }) => {
    if (!fired.current) return;
    if (e.detail === 0) {
      fired.current = false;
      return;
    }
    if (!ownContent(e.currentTarget as Element, e.target)) return;
    fired.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);
  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: release,
    onPointerCancel: release,
    onPointerLeave: release,
    onClickCapture,
  };
}

/** Whether `target` is `el`'s own content: inside it, and not in a dialog within it. */
function ownContent(el: Element, target: EventTarget | null): boolean {
  if (!(target instanceof Node) || !el.contains(target)) return false;
  const start = target instanceof Element ? target : target.parentElement;
  // An element inside with its own press and hold (a reaction, whose
  // tooltip shows on a hold) keeps it.
  const own = start?.closest("[data-tip-hold]");
  if (own && el.contains(own) && own !== el) return false;
  const dialog = start?.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"]');
  return !dialog || !el.contains(dialog) || dialog === el;
}
