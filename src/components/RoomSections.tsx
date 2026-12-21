import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import type { RoomGroup } from "../matrix/hooks";

const KEY = "aether.sections";
/** The smallest a resized section may be: about one row. */
export const MIN_SECTION_HEIGHT = 48;
const STEP = 24;

/** A section's remembered state: collapsed, and a height it's held to (none: as tall as its rooms). */
export interface SectionPref {
  collapsed?: boolean;
  height?: number;
}
type Prefs = Partial<Record<RoomGroup, SectionPref>>;

function load(): Prefs {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Prefs) : {};
  } catch {
    return {};
  }
}

/** Each room-list section's collapsed state and height, remembered across visits. */
export function useSectionPrefs(): [Prefs, (group: RoomGroup, change: SectionPref) => void] {
  const [prefs, setPrefs] = useState(load);
  const update = useCallback((group: RoomGroup, change: SectionPref) => {
    setPrefs((p) => {
      const merged: SectionPref = { ...p[group], ...change };
      // An unset height is dropped, not stored as undefined.
      if (merged.height === undefined) delete merged.height;
      if (!merged.collapsed) delete merged.collapsed;
      const next: Prefs = { ...p, [group]: merged };
      if (!Object.keys(merged).length) delete next[group];
      localStorage.setItem(KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  return [prefs, update];
}

/**
 * The handle under a section: drag it (or focus it and use the arrow keys)
 * to hold the section to a height, past which it scrolls; dragging it down
 * to the section's full height, or double-clicking, lets it grow again.
 */
export function SectionDivider({
  label,
  list,
  height,
  onResize,
}: {
  /** The section's name, for screen readers. */
  label: string;
  /** The section's list, measured for its current and full heights. */
  list: RefObject<HTMLElement | null>;
  height: number | undefined;
  onResize(height: number | undefined): void;
}) {
  const drag = useRef<{ y: number; from: number } | null>(null);

  // A height within bounds; at or past the list's full height, none.
  const settle = useCallback(
    (h: number): number | undefined => {
      const full = list.current?.scrollHeight ?? Infinity;
      if (h >= full) return undefined;
      return Math.round(Math.max(MIN_SECTION_HEIGHT, h));
    },
    [list],
  );

  function onPointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    drag.current = { y: e.clientY, from: list.current?.clientHeight ?? height ?? MIN_SECTION_HEIGHT };
  }
  function onPointerMove(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d) return;
    onResize(settle(d.from + e.clientY - d.y));
  }
  function onPointerUp() {
    drag.current = null;
  }
  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const now = list.current?.clientHeight ?? height ?? MIN_SECTION_HEIGHT;
    if (e.key === "ArrowUp") onResize(settle(now - STEP));
    else if (e.key === "ArrowDown") onResize(settle(now + STEP));
    else if (e.key === "Home") onResize(MIN_SECTION_HEIGHT);
    else if (e.key === "End") onResize(undefined);
    else return;
    e.preventDefault();
  }

  return (
    <div
      className="section-divider"
      role="separator"
      aria-orientation="horizontal"
      aria-label={`Resize ${label}`}
      aria-valuenow={height}
      aria-valuemin={MIN_SECTION_HEIGHT}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={() => onResize(undefined)}
      onKeyDown={onKeyDown}
      title="Drag to resize; double-click to fit"
    />
  );
}
