import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

const KEY = "aether.sidebarWidth";
export const DEFAULT_WIDTH = 300;
export const MIN_WIDTH = 220;
const MAX_WIDTH = 560;
const STEP = 16;

/** The widest the sidebar may be: 560px, and never more than 60% of the window. */
function maxWidth(): number {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.floor(window.innerWidth * 0.6)));
}

export function clampWidth(w: number): number {
  return Math.round(Math.min(maxWidth(), Math.max(MIN_WIDTH, w)));
}

function savedWidth(): number {
  const n = Number(localStorage.getItem(KEY));
  return Number.isFinite(n) && n > 0 ? clampWidth(n) : DEFAULT_WIDTH;
}

/**
 * The sidebar's width, remembered across visits and kept within bounds as
 * the window resizes, and the widest it may be now.
 */
export function useSidebarWidth(): [number, (w: number, save?: boolean) => void, number] {
  const [width, setWidth] = useState(savedWidth);
  const [max, setMax] = useState(maxWidth);
  const set = useCallback((w: number, save = true) => {
    const next = clampWidth(w);
    setWidth(next);
    if (save) localStorage.setItem(KEY, String(next));
  }, []);
  useEffect(() => {
    const onResize = () => {
      setMax(maxWidth());
      setWidth((w) => clampWidth(w));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return [width, set, max];
}

/**
 * The sidebar's right edge: drag it to resize, or focus it and use the
 * arrow keys (Home and End for the narrowest and widest); double-click to
 * go back to the default width.
 */
export function SidebarResizer({
  width,
  max,
  onResize,
}: {
  width: number;
  /** The widest it may be now (from useSidebarWidth). */
  max: number;
  onResize(w: number, save?: boolean): void;
}) {
  const drag = useRef<{ startX: number; startWidth: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { startX: e.clientX, startWidth: width };
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    // Saved once, when the drag ends.
    onResize(drag.current.startWidth + e.clientX - drag.current.startX, false);
  };
  const end = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    onResize(drag.current.startWidth + e.clientX - drag.current.startX);
    drag.current = null;
    setDragging(false);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next =
      e.key === "ArrowLeft" ? width - STEP : e.key === "ArrowRight" ? width + STEP : e.key === "Home" ? MIN_WIDTH : e.key === "End" ? max : null;
    if (next === null) return;
    e.preventDefault();
    onResize(next);
  };

  // Keep the cursor and stop text selection everywhere while dragging.
  useEffect(() => {
    document.body.classList.toggle("resizing", dragging);
    return () => document.body.classList.remove("resizing");
  }, [dragging]);

  return (
    <div
      className={`sidebar-resizer ${dragging ? "active" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the sidebar"
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={max}
      aria-valuenow={width}
      tabIndex={0}
      title="Drag to resize; double-click to reset"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={end}
      onPointerCancel={end}
      onDoubleClick={() => onResize(DEFAULT_WIDTH)}
      onKeyDown={onKeyDown}
    />
  );
}
