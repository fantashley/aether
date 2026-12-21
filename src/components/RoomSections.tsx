import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import type { RoomGroup } from "../matrix/hooks";

const KEY = "aether.sections";
/** The smallest a resized section may be: about one row. */
export const MIN_SECTION_HEIGHT = 48;
const STEP = 24;

/** A section's remembered state: collapsed, and a height it's held to (none: as tall as its rooms). */
export interface SectionPref {
  collapsed?: boolean;
  height?: number;
  /** How its rooms are sorted: by name, in your own order (favorites), or (unset) by latest activity. */
  sort?: "name" | "manual";
}
type Prefs = Partial<Record<RoomGroup, SectionPref>>;

const GROUPS: RoomGroup[] = ["invites", "favorites", "people", "rooms", "low"];

/** What's stored, checked field by field: anything odd is dropped, so no section is ever hidden by it. */
export function parsePrefs(raw: string | null): Prefs {
  let v: unknown;
  try {
    v = JSON.parse(raw ?? "{}");
  } catch {
    return {};
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  const prefs: Prefs = {};
  for (const g of GROUPS) {
    const p = (v as Record<string, unknown>)[g];
    if (!p || typeof p !== "object") continue;
    const { collapsed, height, sort } = p as Record<string, unknown>;
    const pref: SectionPref = {};
    if (collapsed === true) pref.collapsed = true;
    if (sort === "name" || (sort === "manual" && g === "favorites")) pref.sort = sort;
    if (typeof height === "number" && Number.isFinite(height) && height >= MIN_SECTION_HEIGHT) pref.height = Math.round(height);
    if (Object.keys(pref).length) prefs[g] = pref;
  }
  return prefs;
}

function load(): Prefs {
  try {
    return parsePrefs(localStorage.getItem(KEY));
  } catch {
    return {}; // Storage blocked.
  }
}

/** Each room-list section's collapsed state and height, remembered across visits. */
export function useSectionPrefs(): [Prefs, (group: RoomGroup, change: SectionPref) => void] {
  const [prefs, setPrefs] = useState(load);
  const changed = useRef(false);
  const update = useCallback((group: RoomGroup, change: SectionPref) => {
    changed.current = true;
    setPrefs((p) => {
      const merged: SectionPref = { ...p[group], ...change };
      // An unset height is dropped, not stored as undefined.
      if (merged.height === undefined) delete merged.height;
      if (!merged.collapsed) delete merged.collapsed;
      if (merged.sort !== "name" && merged.sort !== "manual") delete merged.sort;
      const next: Prefs = { ...p, [group]: merged };
      if (!Object.keys(merged).length) delete next[group];
      return next;
    });
  }, []);
  // Saved after a change; if storage refuses, the change still holds for now.
  useEffect(() => {
    if (!changed.current) return;
    try {
      localStorage.setItem(KEY, JSON.stringify(prefs));
    } catch {
      // Blocked or full: not remembered.
    }
  }, [prefs]);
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
  // The section's full height, for the value read out: a share of it, in percent.
  const [full, setFull] = useState<number | null>(null);
  useLayoutEffect(() => {
    const h = list.current?.scrollHeight ?? null;
    if (h !== full) setFull(h);
  });
  const percent = height === undefined || !full ? 100 : Math.max(1, Math.min(100, Math.round((height / full) * 100)));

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
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={height === undefined ? "Full height" : `${height} pixels`}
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

const ORDER_KEY = "aether.sectionOrder";
/** The sections that can be moved, in their default order (Invites stays on top). */
export const MOVABLE: RoomGroup[] = ["favorites", "people", "rooms", "low"];

/** A stored section order, checked: each movable section once, any missing added at the end. */
export function parseOrder(raw: string | null): RoomGroup[] {
  let v: unknown;
  try {
    v = JSON.parse(raw ?? "[]");
  } catch {
    return MOVABLE;
  }
  const list = Array.isArray(v) ? v : [];
  const seen = list.filter((g, i): g is RoomGroup => MOVABLE.includes(g as RoomGroup) && list.indexOf(g) === i);
  for (const g of MOVABLE) if (!seen.includes(g)) seen.push(g);
  return seen;
}

/** The order of the room list's sections, remembered: Invites first, then the rest as arranged. */
export function useSectionOrder(): [RoomGroup[], (group: RoomGroup, by: -1 | 1) => void] {
  const [order, setOrder] = useState(() => {
    try {
      return parseOrder(localStorage.getItem(ORDER_KEY));
    } catch {
      return MOVABLE;
    }
  });
  const changed = useRef(false);
  const move = useCallback((group: RoomGroup, by: -1 | 1) => {
    changed.current = true;
    setOrder((o) => {
      const i = o.indexOf(group);
      const j = i + by;
      if (i < 0 || j < 0 || j >= o.length) return o;
      const next = [...o];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  }, []);
  useEffect(() => {
    if (!changed.current) return;
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(order));
    } catch {
      // Blocked or full: not remembered.
    }
  }, [order]);
  const all = useMemo<RoomGroup[]>(() => ["invites", ...order], [order]);
  return [all, move];
}

/**
 * How many single steps move `group` past the next section shown (in
 * `shown`) that way: sections with nothing to show here are stepped over.
 * 0 if it's already at that end.
 */
export function stepsPast(order: RoomGroup[], shown: RoomGroup[], group: RoomGroup, by: -1 | 1): number {
  const i = shown.indexOf(group);
  const neighbor = i < 0 ? undefined : shown[i + by];
  if (!neighbor) return 0;
  return Math.abs(order.indexOf(neighbor) - order.indexOf(group));
}
