import { useCallback, useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";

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
  useEffect(() => cancel, [cancel]);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent) => {
      fired.current = false;
      if (e.pointerType !== "touch" || !e.isPrimary) return;
      cancel();
      const x = e.clientX;
      const y = e.clientY;
      const timer = window.setTimeout(() => {
        press.current = null;
        fired.current = true;
        onLongPress({ x, y });
      }, LONG_PRESS_MS);
      press.current = { x, y, timer };
    },
    [cancel, onLongPress],
  );
  const onPointerMove = useCallback(
    (e: ReactPointerEvent) => {
      const p = press.current;
      if (p && Math.hypot(e.clientX - p.x, e.clientY - p.y) > SLOP) cancel();
    },
    [cancel],
  );
  // The tap that ends a hold isn't also a click on what's under it.
  const onClickCapture = useCallback((e: { preventDefault(): void; stopPropagation(): void }) => {
    if (!fired.current) return;
    fired.current = false;
    e.preventDefault();
    e.stopPropagation();
  }, []);
  // The browser's own long-press menu (Android) gives way to ours.
  const onContextMenu = useCallback((e: { preventDefault(): void; nativeEvent: Event }) => {
    if ((e.nativeEvent as PointerEvent).pointerType === "touch" || press.current || fired.current) e.preventDefault();
  }, []);

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onClickCapture,
    onContextMenu,
  };
}
