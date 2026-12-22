import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { safeInsets } from "../safeArea";
import type { Room } from "matrix-js-sdk";
import { formatDay, formatTime, memberColorSlot, sameDay } from "../matrix/events";
import { useClient } from "../matrix/hooks";
import type { Reader } from "../matrix/receipts";
import { Avatar } from "./Avatar";

/** How many faces to show before "+N": what fits in the timeline's right margin (--seen-width). */
export const MAX_FACES = 3;

/** "Seen 9:41 PM" today, "Seen yesterday at 9:41 PM", "Seen Monday, December 14 at 9:41 PM". */
export function seenAt(ts: number | null, now = Date.now()): string {
  if (ts === null) return "Seen";
  if (sameDay(ts, now)) return `Seen ${formatTime(ts)}`;
  const day = sameDay(ts, now - 86_400_000) ? "yesterday" : formatDay(ts);
  return `Seen ${day} at ${formatTime(ts)}`;
}

function names(room: Room, readers: Reader[]): string {
  const n = readers.map((r) => room.getMember(r.userId)?.name ?? r.userId);
  if (n.length === 1) return n[0];
  if (n.length <= 3) return `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
  return `${n.slice(0, 2).join(", ")} and ${n.length - 2} others`;
}

/** The faces of the people whose latest read message is this one, with who and when on a click. */
export function ReadReceipts({ room, readers }: { room: Room; readers: Reader[] }) {
  const me = useClient().getUserId();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight?: number } | null>(null);

  // On the page, not in the timeline, so the timeline's edges never cut it
  // off: above the faces if it fits, else below, kept inside the screen.
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const el = list.current;
    const at = button.current?.getBoundingClientRect();
    if (!el || !at) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const s = safeInsets();
    const minLeft = s.left + 8, maxRight = window.innerWidth - s.right - 8;
    const minTop = s.top + 8, maxBottom = window.innerHeight - s.bottom - 8;
    const left = Math.max(minLeft, Math.min(at.right - w, maxRight - w));
    const above = at.top - 4 - minTop;
    const below = maxBottom - (at.bottom + 4);
    if (h <= above) setPos({ left, top: at.top - 4 - h });
    else if (h <= below || below >= above) setPos({ left, top: at.bottom + 4, maxHeight: Math.max(0, below) });
    else setPos({ left, top: minTop, maxHeight: Math.max(0, above) });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !list.current?.contains(t)) setOpen(false);
    };
    // It's placed for where the faces were: close it once they move.
    const onScroll = (e: Event) => {
      if (!(e.target instanceof Node && list.current?.contains(e.target))) setOpen(false);
    };
    const onResize = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open]);

  if (!readers.length) return null;
  const faces = readers.slice(0, MAX_FACES);
  const more = readers.length - faces.length;
  return (
    <div className="read-receipts" ref={box}>
      <button
        ref={button}
        type="button"
        className="read-receipts-faces"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={`Seen by ${names(room, readers)}`}
        title={`Seen by ${names(room, readers)}`}
        onClick={() => setOpen((o) => !o)}
      >
        {faces.map((r) => {
          const m = room.getMember(r.userId);
          return <Avatar key={r.userId} id={r.userId} name={m?.name ?? r.userId} mxc={m?.getMxcAvatarUrl() ?? undefined} size={16} slot={memberColorSlot(room, r.userId, me)} />;
        })}
        {more > 0 && <span className="read-receipts-more">{more > 99 ? "99+" : `+${more}`}</span>}
      </button>
      {open &&
        createPortal(
          <div
            className="read-receipts-list"
            id={listId}
            role="dialog"
            aria-label="Seen by"
            ref={list}
            style={pos ? { left: pos.left, top: pos.top, maxHeight: pos.maxHeight } : { visibility: "hidden", left: 0, top: 0 }}
          >
            <ul>
              {readers.map((r) => {
                const m = room.getMember(r.userId);
                return (
                  <li key={r.userId}>
                    <Avatar id={r.userId} name={m?.name ?? r.userId} mxc={m?.getMxcAvatarUrl() ?? undefined} size={24} slot={memberColorSlot(room, r.userId, me)} />
                    <span className="read-receipts-who">
                      <strong>{m?.name ?? r.userId}</strong>
                      <span>{seenAt(r.ts)}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>,
          document.body,
        )}
    </div>
  );
}
