import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

const HOVER_DELAY = 150;

/**
 * Quick tooltips for elements with data-tip: shown 150 ms after the
 * pointer rests on one (the browser's own title tooltip waits about a
 * second and can't be sped up), or at once on keyboard focus. Mount once.
 */
export function Tooltips() {
  const [tip, setTip] = useState<{ text: string; left: number; top: number; below: boolean } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const current = useRef<Element | null>(null);

  useEffect(() => {
    const show = (el: Element) => {
      const text = el.getAttribute("data-tip");
      if (!text || !el.isConnected) return;
      const r = el.getBoundingClientRect();
      const below = r.top < 40;
      setTip({ text, left: r.left + r.width / 2, top: below ? r.bottom + 6 : r.top - 6, below });
    };
    const hide = () => {
      clearTimeout(timer.current);
      current.current = null;
      setTip(null);
    };
    const target = (e: Event) => (e.target instanceof Element ? e.target.closest("[data-tip]") : null);
    const onOver = (e: PointerEvent) => {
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
      const el = target(e);
      if (!el) return;
      hide();
      current.current = el;
      // Only for keyboard focus, not a click.
      if ((el as HTMLElement).matches(":focus-visible")) show(el);
    };
    document.addEventListener("pointerover", onOver);
    document.addEventListener("pointerout", onOut);
    document.addEventListener("pointerdown", hide, true);
    // Activating it, by pointer or keyboard, hides it too.
    document.addEventListener("click", hide, true);
    document.addEventListener("keydown", hide, true);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("focusout", hide);
    document.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    return () => {
      clearTimeout(timer.current);
      document.removeEventListener("pointerover", onOver);
      document.removeEventListener("pointerout", onOut);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("click", hide, true);
      document.removeEventListener("keydown", hide, true);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
    };
  }, []);

  // Keep it inside the window.
  const box = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  useEffect(() => {
    const el = box.current;
    if (!el || !tip) return setShift(0);
    const r = el.getBoundingClientRect();
    setShift(r.left < 4 ? 4 - r.left : r.right > window.innerWidth - 4 ? window.innerWidth - 4 - r.right : 0);
  }, [tip]);

  if (!tip) return null;
  return createPortal(
    <div
      ref={box}
      className={`tooltip ${tip.below ? "below" : ""}`}
      role="tooltip"
      aria-hidden
      style={{ left: tip.left + shift, top: tip.top }}
    >
      {tip.text}
    </div>,
    document.body,
  );
}
