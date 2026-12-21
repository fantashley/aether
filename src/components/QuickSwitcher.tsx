import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useClient } from "../matrix/hooks";
import { matchEntries, switcherEntries } from "../matrix/switcher";
import { RoomAvatar } from "./Avatar";

/** At most this many results are shown; typing more narrows them. */
const LIMIT = 50;

/** Ctrl/Cmd+K: find a room or person by name or address, and open it. */
export function QuickSwitcher({ onOpen, onClose }: { onOpen(roomId: string): void; onClose(): void }) {
  const client = useClient();
  // The list as it was when opened, so results don't move while you choose.
  const entries = useMemo(() => switcherEntries(client), [client]);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // Whether a room was chosen (rather than the switcher cancelled).
  const chose = useRef(false);
  // What had focus before (noted on the first render, before the search box takes it).
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));

  // The switcher is on top: Escape and Tab are its alone while it's open.
  // Caught on the window before anything else sees them (other popovers
  // listen on the document, or later), and stopped there.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        close.current();
      } else if (e.key === "Tab") {
        // Nothing else in it takes focus: keep it in the search box.
        e.preventDefault();
        e.stopImmediatePropagation();
        box.current?.focus();
      }
    };
    // Focus that wanders out (a click on the page behind, say) comes back.
    const onFocus = (e: FocusEvent) => {
      if (e.target instanceof Node && !list.current?.closest(".switcher")?.contains(e.target)) box.current?.focus();
    };
    // Focus the box here too: in development, StrictMode's replayed effect has just sent focus back to the opener.
    box.current?.focus();
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocus);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocus);
      // Cancelled: back to where you were. (Choosing a room moves you on.)
      if (!chose.current && opener?.isConnected) opener.focus();
    };
  }, [opener]);
  const shown = matchEntries(entries, query).slice(0, LIMIT);
  const current = Math.min(active, shown.length - 1);

  useEffect(() => {
    list.current?.querySelector(`[data-index="${current}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [current]);

  function choose(i: number) {
    const entry = shown[i];
    if (!entry) return;
    chose.current = true;
    onOpen(entry.room.roomId);
    onClose();
  }

  function onKeyDown(e: KeyboardEvent) {
    // Keys that pick a word in an input method aren't ours.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (shown.length) setActive((current + 1) % shown.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (shown.length) setActive((current - 1 + shown.length) % shown.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(current);
    }
  }

  const optionId = (i: number) => `switcher-option-${i}`;
  return createPortal(
    <div className="dialog-backdrop switcher-backdrop" onClick={onClose}>
      <div className="dialog switcher" role="dialog" aria-modal="true" aria-label="Go to a room or person" onClick={(e) => e.stopPropagation()}>
        <input
          className="search"
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="switcher-list"
          aria-autocomplete="list"
          aria-activedescendant={shown.length ? optionId(current) : undefined}
          aria-label="Search rooms and people"
          placeholder="Search rooms and people"
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
          ref={box}
          autoFocus
          autoComplete="off"
          spellCheck={false}
        />
        <ul className="switcher-list" id="switcher-list" role="listbox" aria-label="Rooms and people" ref={list}>
          {shown.map((entry, i) => (
            <li
              key={entry.room.roomId}
              id={optionId(i)}
              data-index={i}
              role="option"
              aria-selected={i === current}
              className={`switcher-option${i === current ? " active" : ""}`}
              onMouseMove={() => i !== current && setActive(i)}
              onClick={() => choose(i)}
            >
              <RoomAvatar room={entry.room} size={24} />
              <span className="switcher-name">{entry.name}</span>
              {entry.alias && entry.alias !== entry.name && <span className="switcher-alias">{entry.alias}</span>}
            </li>
          ))}
        </ul>
        {!shown.length && <p className="muted switcher-empty">{entries.length ? "Nothing matches that." : "You're not in any rooms yet."}</p>}
      </div>
    </div>,
    document.body,
  );
}

/** Whether a key press is the switcher's shortcut: Ctrl+K, or Cmd+K on a Mac. */
export function isSwitcherKey(e: { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
  return e.key.toLowerCase() === "k" && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
}

/**
 * Whether the switcher is open. Ctrl/Cmd+K opens or closes it (the
 * browser's own use of it gives way, as in Element), except while another
 * dialog has the app: that one is finished or cancelled first.
 */
export function useSwitcherShortcut(): [boolean, (open: boolean) => void] {
  const [open, setOpen] = useState(false);
  const isOpen = useRef(open);
  isOpen.current = open;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!isSwitcherKey(e) || e.isComposing) return;
      if (!isOpen.current && document.querySelector('[aria-modal="true"]')) return;
      e.preventDefault();
      setOpen((o) => !o);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return [open, setOpen];
}
