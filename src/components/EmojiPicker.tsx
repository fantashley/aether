import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import {
  GROUPS,
  loadEmoji,
  recentEmoji,
  rememberEmoji,
  savedTone,
  saveTone,
  searchEmoji,
  withSkin,
  type Emoji,
} from "../matrix/emoji";
import { safeInsets } from "../safeArea";

const TONES = ["✋", "✋🏻", "✋🏼", "✋🏽", "✋🏾", "✋🏿"];
const WIDTH = 344;
const HEIGHT = 420;

interface Props {
  /** The button it opened from: the picker sits beside it, inside the window. */
  anchor: HTMLElement;
  onPick(unicode: string): void;
  onClose(): void;
  /** Stay open after a pick (for typing several into a message). */
  stayOpen?: boolean;
  /** Where focus goes when Escape closes it (default: the anchor). */
  returnFocus?: HTMLElement | null;
  label?: string;
  /** A row of one-click choices above the search (the quick reactions). */
  quick?: readonly string[];
}

/** Every emoji, searchable by name, tag or :shortcode:, with recent ones first and a skin tone. */
export function EmojiPicker({ anchor, onPick, onClose, stayOpen, returnFocus, label = "Emoji", quick }: Props) {
  const [all, setAll] = useState<Emoji[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const [tone, setTone] = useState(savedTone);
  const [recent, setRecent] = useState(recentEmoji);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    setFailed(false);
    loadEmoji().then(
      (e) => live && setAll(e),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  // Beside the anchor: above it if there's room, else below; inside the window.
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.getBoundingClientRect();
      // Inside the safe area (clear of the status bar, notch and home indicator).
      const s = safeInsets();
      const minX = s.left + 8, maxX = window.innerWidth - s.right - 8;
      const minY = s.top + 8, maxY = window.innerHeight - s.bottom - 8;
      const w = Math.min(WIDTH, maxX - minX);
      const h = Math.min(HEIGHT, maxY - minY);
      const left = Math.min(Math.max(minX, r.right - w), maxX - w);
      const top = r.top - h - 6 >= minY ? r.top - h - 6 : Math.min(r.bottom + 6, maxY - h);
      setPos({ left, top: Math.max(minY, top), width: w, height: h });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [anchor]);

  // Search takes focus once, when the picker first shows (not again as the
  // page re-renders under it, a pick changing the message box, say). Not on
  // a touch screen: there the keyboard would come up over the page, hiding
  // the message box the emoji go into. Search is a tap away.
  const placed = pos !== null;
  useEffect(() => {
    if (placed && !touchScreen()) search.current?.focus();
  }, [placed]);

  // Close on Escape, or a click outside (the anchor toggles it itself).
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !anchor.contains(t)) onClose();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        (returnFocus ?? anchor).focus();
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose, returnFocus]);

  const results = useMemo(() => (all && query.trim() ? searchEmoji(all, query) : null), [all, query]);
  const byGroup = useMemo(() => {
    const m = new Map<number, Emoji[]>();
    for (const e of all ?? []) m.set(e.group, [...(m.get(e.group) ?? []), e]);
    return m;
  }, [all]);

  // Recently used, less any this system can't draw (kept in the stored list).
  const shownRecent = useMemo(() => {
    if (!all) return recent;
    const drawable = new Set(all.flatMap((e) => [e.unicode, ...(e.skins ?? [])]));
    return recent.filter((u) => drawable.has(u));
  }, [all, recent]);

  function pick(unicode: string) {
    rememberEmoji(unicode);
    setRecent(recentEmoji());
    onPick(unicode);
    if (!stayOpen) onClose();
    // Picked from a search on a touch screen: put the keyboard away, so
    // what was picked shows where it went.
    else if (touchScreen()) search.current?.blur();
  }

  function onSearchKey(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && results?.[0]) {
      e.preventDefault();
      pick(withSkin(results[0], tone));
    }
  }

  const cell = (unicode: string, name: string, key: string) => (
    <button
      key={key}
      type="button"
      className="emoji-cell"
      onClick={() => pick(unicode)}
      onMouseEnter={() => setHovered(name)}
      onFocus={() => setHovered(name)}
      aria-label={name}
      title={name}
    >
      {unicode}
    </button>
  );
  const grid = (list: Emoji[]) => list.map((e) => cell(withSkin(e, tone), e.label, e.unicode));

  if (!pos) return null;
  return createPortal(
    <div
      ref={box}
      className="emoji-picker"
      role="dialog"
      aria-label={label}
      style={{ left: pos.left, top: pos.top, width: pos.width, height: pos.height }}
    >
      {quick && quick.length > 0 && (
        <div className="emoji-quick" role="group" aria-label="Quick reactions">
          {quick.map((q) => (
            <button key={q} type="button" onClick={() => pick(q)} aria-label={`React with ${q}`}>
              {q}
            </button>
          ))}
        </div>
      )}
      <div className="emoji-top">
        <input
          ref={search}
          type="search"
          className="search"
          placeholder="Search emoji"
          aria-label="Search emoji"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onSearchKey}
        />
        <div className="emoji-tones" role="radiogroup" aria-label="Skin tone">
          {TONES.map((t, i) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={tone === i}
              aria-label={i === 0 ? "Default skin tone" : `Skin tone ${i}`}
              className={tone === i ? "active" : ""}
              onClick={() => {
                setTone(i);
                saveTone(i);
              }}
            >
              {t}
            </button>
          ))}
        </div>
      </div>
      {!results && all && (
        <nav className="emoji-tabs" aria-label="Emoji categories">
          {shownRecent.length > 0 && (
            <button type="button" title="Recently used" aria-label="Recently used" onClick={() => body.current?.querySelector("#emoji-recent")?.scrollIntoView()}>
              <TabIcon id="recent" />
            </button>
          )}
          {GROUPS.map((g) => (
            <button key={g.id} type="button" title={g.name} aria-label={g.name} onClick={() => body.current?.querySelector(`#emoji-g${g.id}`)?.scrollIntoView()}>
              <TabIcon id={g.id} />
            </button>
          ))}
        </nav>
      )}
      <div className="emoji-body" ref={body}>
        {failed ? (
          <p className="muted">
            Couldn't load emoji.{" "}
            <button className="btn-link" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          </p>
        ) : !all ? (
          <p className="muted">Loading emoji…</p>
        ) : results ? (
          results.length ? (
            <div className="emoji-grid">{grid(results)}</div>
          ) : (
            <p className="muted">No emoji match “{query.trim()}”.</p>
          )
        ) : (
          <>
            {shownRecent.length > 0 && (
              <section id="emoji-recent">
                <h4>Recently used</h4>
                <div className="emoji-grid">{shownRecent.map((u) => cell(u, u, `r${u}`))}</div>
              </section>
            )}
            {GROUPS.map((g) => (
              <section key={g.id} id={`emoji-g${g.id}`}>
                <h4>{g.name}</h4>
                <div className="emoji-grid">{grid(byGroup.get(g.id) ?? [])}</div>
              </section>
            ))}
          </>
        )}
      </div>
      <div className="emoji-foot" aria-hidden>
        {hovered ?? " "}
      </div>
    </div>,
    document.body,
  );
}

/** A category's icon: a line drawing, so it doesn't look like an emoji to pick. */
const TAB_ICONS: Record<string, string> = {
  recent: "M12 4a8 8 0 100 16 8 8 0 000-16M12 7.5V12l3 2",
  0: "M12 4a8 8 0 100 16 8 8 0 000-16M9 10v.01M15 10v.01M8.5 14c1.8 2.4 5.2 2.4 7 0",
  1: "M12 4.5a3.5 3.5 0 100 7 3.5 3.5 0 000-7M5 20c.5-3.6 3.3-5.5 7-5.5s6.5 1.9 7 5.5",
  3: "M5 19c0-8 5-13 14-14 0 9-5 14-12 13M5 19c2-4 5-7 9-9",
  4: "M7 4v5a2.5 2.5 0 005 0V4M9.5 11.5V20M17 20V4c-2 1.5-3 4-3 7h3",
  5: "M12 20.5c4-4.5 6-7.7 6-10.5a6 6 0 10-12 0c0 2.8 2 6 6 10.5M12 8a2 2 0 100 4 2 2 0 000-4",
  6: "M8 4h8v5a4 4 0 01-8 0zM8 5.5H5c0 3 1 4.5 3 4.5M16 5.5h3c0 3-1 4.5-3 4.5M12 13v4M8.5 20h7M10 17h4",
  7: "M9 16.5c0-2-3-3.3-3-6.5a6 6 0 1112 0c0 3.2-3 4.5-3 6.5zM9.5 20h5",
  8: "M9.5 4l-2 16M16.5 4l-2 16M4.5 9h15.5M4 15h15.5",
  9: "M6 21V4M6 5c4-2 7 2 12 0v9c-5 2-8-2-12 0",
};

function TabIcon({ id }: { id: string | number }) {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden>
      <path d={TAB_ICONS[id]} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** Whether the main pointer is a finger. */
function touchScreen(): boolean {
  return typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}
