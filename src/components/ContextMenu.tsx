import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { safeInsets } from "../safeArea";

export interface MenuItem {
  label: ReactNode;
  /** Tells items apart when their labels aren't text. */
  key?: string;
  onSelect(): void;
  danger?: boolean;
  /** Draw a line above this item. */
  separator?: boolean;
  /** One of a set of choices: whether it's the one chosen. */
  checked?: boolean;
  /** A line under the label, for what choosing it means. */
  hint?: string;
}

interface Props {
  /** Where it opened: the pointer, or the element's corner from the keyboard. */
  x: number;
  y: number;
  label: string;
  items: MenuItem[];
  onClose(): void;
  /** Focus goes back here on Escape. */
  returnFocus?: HTMLElement | null;
  /**
   * Opened by pressing and holding: it opens clear of the finger (scrolling
   * if it must), no item starts out highlighted, and only a tap that starts
   * on it chooses an item, never the opening finger lifting.
   */
  touch?: boolean;
  /**
   * Leave focus where it is (a text box, say, with the phone's keyboard up):
   * nothing in the menu takes it, even when tapped, so the keyboard stays
   * and the page doesn't move under the menu.
   */
  keepFocus?: boolean;
  /** The button that opened it: pressing it again is left to that button (to close it), not taken as a press outside. */
  trigger?: HTMLElement | null;
}

/** How far a touch menu keeps from the finger that opened it. */
export const TOUCH_GAP = 24;

/** A menu at a point, inside the window: arrow keys, Home/End, Enter, Escape, or a click outside. */
export function ContextMenu({ x, y, label, items, onClose, returnFocus, touch, keepFocus, trigger }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight?: number }>({ left: x, top: y });
  // A tap on the menu began on it (not the hold that opened it, lifting).
  const pressed = useRef(false);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    // Inside the safe area (clear of the status bar, notch and home indicator).
    const s = safeInsets();
    const minLeft = s.left + 4, maxRight = window.innerWidth - s.right - 4;
    const minTop = s.top + 4, maxBottom = window.innerHeight - s.bottom - 4;
    const left = Math.max(minLeft, Math.min(x, maxRight - w));
    if (!touch) {
      setPos({ left, top: Math.max(minTop, y + h > maxBottom ? y - h : y) });
    } else {
      // Nothing of the menu under the finger: below it if it fits, else
      // above it, else on the roomier side, scrolling.
      const below = maxBottom - (y + TOUCH_GAP);
      const above = y - TOUCH_GAP - minTop;
      if (h <= below) setPos({ left, top: y + TOUCH_GAP });
      else if (h <= above) setPos({ left, top: y - TOUCH_GAP - h });
      else if (below >= above) setPos({ left, top: y + TOUCH_GAP, maxHeight: Math.max(0, below) });
      else setPos({ left, top: minTop, maxHeight: Math.max(0, above) });
    }
    // From the keyboard or a mouse, the first item; from a touch, the menu
    // itself (keys still work), so no item looks chosen.
    if (keepFocus) return;
    if (touch) el.focus();
    else el.querySelector<HTMLButtonElement>("[role^=menuitem]")?.focus();
  }, [x, y, touch, keepFocus]);

  useEffect(() => {
    const close = (e: Event) => {
      const t = e.target as Node;
      if (box.current?.contains(t)) return;
      if (trigger?.contains(t) && e.type === "pointerdown") return;
      onClose();
    };
    const onResize = () => onClose();
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("contextmenu", close, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onResize);
    return () => {
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("contextmenu", close, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onResize);
    };
  }, [onClose, trigger]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const buttons = [...(box.current?.querySelectorAll<HTMLButtonElement>("[role^=menuitem]") ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => buttons[(n + buttons.length) % buttons.length]?.focus();
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? buttons.length - 1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(buttons.length - 1);
    else if (e.key === "Escape" || e.key === "Tab") {
      onClose();
      if (e.key === "Escape") returnFocus?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  }

  return createPortal(
    <div
      ref={box}
      className={`context-menu ${touch ? "touch" : ""}`}
      role="menu"
      tabIndex={-1}
      onPointerDown={(e) => {
        pressed.current = true;
        if (keepFocus) e.preventDefault();
      }}
      onMouseDown={(e) => {
        if (keepFocus) e.preventDefault();
      }}
      aria-label={label} style={pos} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {items.map((item) => (
        <button
          key={item.key ?? String(item.label)}
          type="button"
          role={item.checked === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={item.checked}
          tabIndex={-1}
          className={`${item.danger ? "danger" : ""} ${item.separator ? "separated" : ""}`}
          onClick={(e) => {
            // A pointer's click (detail > 0) that didn't start on the menu is
            // the opening finger lifting. Keys (detail 0) always choose.
            if (touch && e.detail > 0 && !pressed.current) return;
            onClose();
            item.onSelect();
          }}
        >
          {item.checked !== undefined && <span className="menu-check" aria-hidden>{item.checked ? "✓" : ""}</span>}
          {item.hint ? (
            <span className="menu-hinted">
              {item.label}
              <small>{item.hint}</small>
            </span>
          ) : (
            item.label
          )}
        </button>
      ))}
    </div>,
    document.body,
  );
}
