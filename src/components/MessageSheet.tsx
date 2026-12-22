import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { ActionIcon, type ActionIconName } from "./actionIcons";

export interface SheetAction {
  label: string;
  icon: ActionIconName;
  onSelect(): void;
  danger?: boolean;
}

interface Props {
  /** Who sent it, and a line or two of it, so you can see which message you held. */
  sender: string;
  preview: string;
  /** One tap reacts with one of these; those you've already used are marked. */
  reactions: string[];
  mine: (key: string) => boolean;
  onReact(key: string): void;
  /** The full emoji picker. */
  onMoreReactions(): void;
  actions: SheetAction[];
  onClose(): void;
  /** Focus goes back here when it closes. */
  returnFocus?: HTMLElement | null;
}

/** How far the sheet must be pulled down to close it. */
export const DISMISS_DISTANCE = 80;

/**
 * A message's actions on a touch screen, in a sheet from the bottom of the
 * screen, as Element's phone apps have them: the message, a row of quick
 * reactions, and the actions as a list of large rows. Choosing anything
 * closes it, as do a touch outside it, pulling it down, and Escape.
 */
export function MessageSheet({ sender, preview, reactions, mine, onReact, onMoreReactions, actions, onClose, returnFocus }: Props) {
  const sheet = useRef<HTMLDivElement>(null);
  /** Whether a press has begun on the sheet since it opened. */
  const pressed = useRef(false);
  const [drag, setDrag] = useState<{ y: number; id: number; dy: number } | null>(null);

  // Focus the sheet itself, not an item: nothing starts out highlighted
  // (a Delete that a stray tap could take).
  useEffect(() => {
    sheet.current?.focus({ preventScroll: true });
    return () => {
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
  }, [returnFocus]);

  const choose = (run: () => void) => {
    onClose();
    run();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    // Keep Tab inside the sheet.
    if (e.key === "Tab") {
      const items = [...(sheet.current?.querySelectorAll<HTMLElement>("button") ?? [])];
      if (!items.length) return;
      const i = items.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey ? (i <= 0 ? items.length - 1 : i - 1) : i === items.length - 1 ? 0 : i + 1;
      e.preventDefault();
      items[next].focus();
    }
  };

  // Pulling the top of the sheet (its handle and the message) down closes it.
  const onGrabDown = (e: ReactPointerEvent) => {
    if (!e.isPrimary) return;
    setDrag({ y: e.clientY, id: e.pointerId, dy: 0 });
    try {
      (e.currentTarget as Element).setPointerCapture?.(e.pointerId);
    } catch {
      // The pointer is already gone.
    }
  };
  const onGrabMove = (e: ReactPointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    setDrag({ ...drag, dy: Math.max(0, e.clientY - drag.y) });
  };
  const onGrabEnd = (e: ReactPointerEvent) => {
    if (!drag || e.pointerId !== drag.id) return;
    const pulled = drag.dy >= DISMISS_DISTANCE;
    setDrag(null);
    if (pulled) onClose();
  };

  const main = actions.filter((a) => !a.danger);
  const danger = actions.filter((a) => a.danger);

  return createPortal(
    <>
      {/* A touch outside closes it: on the press, so the lift of the finger
          that opened it (which started on the message) doesn't. */}
      <div className="sheet-scrim" onPointerDown={onClose} aria-hidden />
      <div
        ref={sheet}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Message actions"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onPointerDownCapture={() => (pressed.current = true)}
        onClickCapture={(e) => {
          // Lifting the finger that opened it may click what's under it by
          // now. (A click with no detail is from the keyboard.)
          if (e.detail && !pressed.current) e.stopPropagation();
        }}
        style={drag && drag.dy > 0 ? { transform: `translateY(${drag.dy}px)`, transition: "none" } : undefined}
      >
        <div
          className="sheet-grab"
          onPointerDown={onGrabDown}
          onPointerMove={onGrabMove}
          onPointerUp={onGrabEnd}
          onPointerCancel={onGrabEnd}
        >
          <div className="sheet-handle" aria-hidden />
          <div className="sheet-preview">
            <span className="sheet-sender">{sender}</span>
            {preview && <span className="sheet-text">{preview}</span>}
          </div>
        </div>
        <div className="sheet-reactions" role="group" aria-label="Quick reactions">
          {reactions.map((key) => (
            <button
              key={key}
              type="button"
              className={`sheet-reaction ${mine(key) ? "mine" : ""}`}
              aria-pressed={mine(key)}
              aria-label={mine(key) ? `Remove your ${key} reaction` : `React with ${key}`}
              onClick={() => choose(() => onReact(key))}
            >
              {key}
            </button>
          ))}
          <button type="button" className="sheet-reaction sheet-more" aria-label="More reactions" onClick={() => choose(onMoreReactions)}>
            <ActionIcon name="react" size={22} />
          </button>
        </div>
        <ul className="sheet-actions">
          {main.map((a) => (
            <li key={a.label}>
              <button type="button" className="sheet-action" onClick={() => choose(a.onSelect)}>
                <ActionIcon name={a.icon} size={20} filled={a.label === "Unpin"} />
                <span>{a.label}</span>
              </button>
            </li>
          ))}
          {danger.map((a) => (
            <li key={a.label} className="sheet-danger">
              <button type="button" className="sheet-action danger" onClick={() => choose(a.onSelect)}>
                <ActionIcon name={a.icon} size={20} />
                <span>{a.label}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </>,
    document.body,
  );
}

/** The quick reactions: those you've used lately first, then the usual ones, six in all. */
export function quickReactions(recent: string[], defaults: string[], count = 6): string[] {
  const out: string[] = [];
  for (const k of [...recent, ...defaults]) {
    if (!out.includes(k)) out.push(k);
    if (out.length === count) break;
  }
  return out;
}
