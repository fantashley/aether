import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { safeInsets } from "../safeArea";
import { hapticTap } from "./haptics";
import { LONG_PRESS_MS } from "./useLongPress";

const HOVER_DELAY = 150;
/** How far a holding finger may drift before it's no longer a hold. */
const HOLD_SLOP = 10;

/**
 * Quick tooltips for elements with data-tip: shown 150 ms after the
 * pointer rests on one (the browser's own title tooltip waits about a
 * second and can't be sped up), or at once on keyboard focus. On a touch
 * screen, an element that also has data-tip-hold shows its tooltip when
 * pressed and held: the lift that follows doesn't activate it, and the
 * tooltip stays until the next touch. Mount once.
 */
export function Tooltips() {
  // The text, and the element's box it belongs to.
  const [tip, setTip] = useState<{ text: string; at: { top: number; bottom: number; center: number } } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const current = useRef<Element | null>(null);

  useEffect(() => {
    const show = (el: Element) => {
      const text = el.getAttribute("data-tip");
      if (!text || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      setTip({ text, at: { top: r.top, bottom: r.bottom, center: r.left + r.width / 2 } });
    };
    // A tooltip shown by press and hold: it stays until the next touch,
    // whatever the lift and the browser's compatibility events do.
    let held = false;
    const hide = () => {
      clearTimeout(timer.current);
      current.current = null;
      held = false;
      setTip(null);
    };
    const target = (e: Event) => (e.target instanceof Element ? e.target.closest("[data-tip]") : null);
    const onOver = (e: PointerEvent) => {
      if (held && e.pointerType === "touch") return;
      const el = target(e);
      if (el === current.current) return;
      hide();
      if (!el || e.pointerType === "touch") return;
      current.current = el;
      timer.current = setTimeout(() => show(el), HOVER_DELAY);
    };
    // Leaving the element for anything outside it, or for nothing (the
    // pointer left the window), hides it.
    const onOut = (e: PointerEvent) => {
      const el = current.current;
      if (!el || !(e.target instanceof Node) || !el.contains(e.target)) return;
      const to = e.relatedTarget;
      if (!(to instanceof Node) || !el.contains(to)) hide();
    };
    const onFocus = (e: FocusEvent) => {
      if (held) return;
      const el = target(e);
      if (!el) return;
      hide();
      current.current = el;
      // Only for keyboard focus, not a click.
      if ((el as HTMLElement).matches(":focus-visible")) show(el);
    };
    // Press and hold, for touch: the hold in progress, and the click its
    // lift would make, which is swallowed once the tooltip has shown.
    let hold: { el: Element; x: number; y: number; id: number; timer: ReturnType<typeof setTimeout> } | null = null;
    let swallowClick: Element | null = null;
    const endHold = () => {
      if (hold) clearTimeout(hold.timer);
      hold = null;
    };
    const onHoldDown = (e: PointerEvent) => {
      endHold();
      swallowClick = null;
      if (e.pointerType !== "touch" || !e.isPrimary) return;
      const el = target(e);
      if (!el || !el.hasAttribute("data-tip-hold")) return;
      const h = {
        el, x: e.clientX, y: e.clientY, id: e.pointerId,
        timer: setTimeout(() => {
          hold = null;
          // First: on an iPhone it makes a click of its own, which would pass for the lift's.
          hapticTap();
          held = true;
          swallowClick = el;
          show(el);
        }, LONG_PRESS_MS),
      };
      hold = h;
    };
    const onHoldMove = (e: PointerEvent) => {
      if (hold && e.pointerId === hold.id && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > HOLD_SLOP) endHold();
    };
    const onHoldUp = (e: PointerEvent) => {
      if (hold && e.pointerId === hold.id) endHold();
    };
    // The lift after a hold that showed the tooltip: not a tap.
    const onClick = (e: MouseEvent) => {
      const el = swallowClick;
      swallowClick = null;
      // Only the lift's click: a keyboard one (detail 0) still goes through.
      if (el && e.detail !== 0 && e.target instanceof Node && el.contains(e.target)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        return;
      }
      hide();
    };
    // A key press hides it, and ends waiting for a lift's click (a hold
    // the browser followed with no click, say).
    const onKey = () => {
      swallowClick = null;
      hide();
    };
    const onFocusOut = () => {
      if (!held) hide();
    };
    // Nor the browser's own long-press menu, on such an element.
    const onMenu = (e: Event) => {
      const el = target(e);
      if (el?.hasAttribute("data-tip-hold") && (hold?.el === el || swallowClick === el)) e.preventDefault();
    };
    document.addEventListener("pointerover", onOver);
    document.addEventListener("pointerout", onOut);
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("pointerdown", onHoldDown, true);
    document.addEventListener("pointermove", onHoldMove, true);
    document.addEventListener("pointerup", onHoldUp, true);
    document.addEventListener("pointercancel", onHoldUp, true);
    document.addEventListener("contextmenu", onMenu, true);
    // Activating it, by pointer or keyboard, hides it too.
    document.addEventListener("click", onClick, true);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("focusout", onFocusOut);
    document.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      clearTimeout(timer.current);
      endHold();
      document.removeEventListener("pointerover", onOver);
      document.removeEventListener("pointerout", onOut);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("pointerdown", onHoldDown, true);
      document.removeEventListener("pointermove", onHoldMove, true);
      document.removeEventListener("pointerup", onHoldUp, true);
      document.removeEventListener("pointercancel", onHoldUp, true);
      document.removeEventListener("contextmenu", onMenu, true);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("focusout", onFocusOut);
      document.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  // Placed once measured: above the element if it fits there, else below
  // if it fits there, else on the side with more room; always inside the
  // window (a tooltip taller than the window is cut to fit).
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !tip) return setPos(null);
    const { width, height } = el.getBoundingClientRect();
    // Placed within the safe area (clear of the status bar and notch).
    const s = safeInsets();
    const at = { top: tip.at.top - s.top, bottom: tip.at.bottom - s.top, center: tip.at.center - s.left };
    const p = placeTooltip(at, width, height, window.innerWidth - s.left - s.right, window.innerHeight - s.top - s.bottom);
    setPos({ ...p, left: p.left + s.left, top: p.top + s.top });
  }, [tip]);

  if (!tip) return null;
  return createPortal(
    <div
      ref={box}
      className="tooltip"
      role="tooltip"
      aria-hidden
      style={
        pos
          ? { left: pos.left, top: pos.top, maxHeight: pos.maxHeight }
          : // Measured first, unseen.
            { left: 0, top: 0, visibility: "hidden" }
      }
    >
      {tip.text}
    </div>,
    document.body,
  );
}

const GAP = 6;
const EDGE = 4;

/** Where a tooltip of this size goes for an element at `at`, in a window of this size. */
export function placeTooltip(
  at: { top: number; bottom: number; center: number },
  width: number,
  height: number,
  winWidth: number,
  winHeight: number,
): { left: number; top: number; maxHeight: number } {
  const roomAbove = at.top - GAP - EDGE;
  const roomBelow = winHeight - EDGE - (at.bottom + GAP);
  // Its preferred spot: above if it fits there, else below if it fits
  // there, else the side with more room (it'll overlap the element).
  let top: number;
  if (height <= roomAbove) top = at.top - GAP - height;
  else if (height <= roomBelow || roomBelow > roomAbove) top = at.bottom + GAP;
  else top = at.top - GAP - height;
  // Then moved, not cut, to fit the window whole; cut only if it's taller
  // than the window itself.
  const usable = Math.max(0, winHeight - 2 * EDGE);
  top = Math.min(Math.max(top, EDGE), Math.max(EDGE, winHeight - EDGE - height));
  const maxHeight = Math.min(usable, winHeight - EDGE - top);
  const left = Math.min(Math.max(at.center - width / 2, EDGE), Math.max(EDGE, winWidth - EDGE - width));
  return { left, top, maxHeight };
}
