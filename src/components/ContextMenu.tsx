import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { safeInsets } from "../safeArea";

export interface MenuItem {
  label: string;
  onSelect(): void;
  danger?: boolean;
  /** Draw a line above this item. */
  separator?: boolean;
  /** One of a set of choices: whether it's the one chosen. */
  checked?: boolean;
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
}

/** A menu at a point, inside the window: arrow keys, Home/End, Enter, Escape, or a click outside. */
export function ContextMenu({ x, y, label, items, onClose, returnFocus }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    // Inside the safe area (clear of the status bar, notch and home indicator).
    const s = safeInsets();
    const minLeft = s.left + 4, maxRight = window.innerWidth - s.right - 4;
    const minTop = s.top + 4, maxBottom = window.innerHeight - s.bottom - 4;
    setPos({
      left: Math.max(minLeft, Math.min(x, maxRight - w)),
      top: Math.max(minTop, y + h > maxBottom ? y - h : y),
    });
    el.querySelector<HTMLButtonElement>("[role^=menuitem]")?.focus();
  }, [x, y]);

  useEffect(() => {
    const close = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) onClose();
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
  }, [onClose]);

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const buttons = [...(box.current?.querySelectorAll<HTMLButtonElement>("[role^=menuitem]") ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const go = (n: number) => buttons[(n + buttons.length) % buttons.length]?.focus();
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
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
    <div ref={box} className="context-menu" role="menu" aria-label={label} style={pos} onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {items.map((item) => (
        <button
          key={item.label}
          type="button"
          role={item.checked === undefined ? "menuitem" : "menuitemradio"}
          aria-checked={item.checked}
          tabIndex={-1}
          className={`${item.danger ? "danger" : ""} ${item.separator ? "separated" : ""}`}
          onClick={() => {
            onClose();
            item.onSelect();
          }}
        >
          {item.checked !== undefined && <span className="menu-check" aria-hidden>{item.checked ? "✓" : ""}</span>}
          {item.label}
        </button>
      ))}
    </div>,
    document.body,
  );
}
