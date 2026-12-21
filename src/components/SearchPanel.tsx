import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { roomDisplayName } from "../matrix/roomName";
import { formatDay, formatTime, memberColorSlot, senderName } from "../matrix/events";
import { searchRoom, searchUnavailable, SearchError, type SearchHit } from "../matrix/search";
import { Avatar } from "./Avatar";

type Results = { term: string; hits: SearchHit[]; nextBatch?: string; count?: number };

/** Searching as you type: after this pause in typing, and from this many characters. */
export const TYPING_PAUSE_MS = 300;
const MIN_CHARS = 2;

/** Search this room's messages. */
export function SearchPanel({ room, onClose, onJump }: { room: Room; onClose(): void; onJump?(eventId: string): void }) {
  const client = useClient();
  const panel = useRef<HTMLElement>(null);
  const [term, setTerm] = useState("");
  const [results, setResults] = useState<Results | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Only the latest search's answer is shown; an older one is canceled.
  const current = useRef<AbortController | null>(null);
  const unavailable = searchUnavailable(room);

  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      current.current?.abort();
    };
  }, [onClose]);

  async function run(searchTerm: string, more?: Results) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    setBusy(true);
    setError(null);
    if (!more) setResults(null);
    try {
      const page = await searchRoom(client, room, searchTerm, more?.nextBatch, controller.signal);
      if (current.current !== controller) return;
      setResults({
        term: searchTerm,
        // A message can turn up on two pages (an edit on one, itself on another).
        hits: more ? [...more.hits, ...page.hits.filter((h) => !more.hits.some((m) => m.id === h.id))] : page.hits,
        nextBatch: page.nextBatch,
        count: page.count,
      });
    } catch (err) {
      if (current.current !== controller) return;
      setError(err instanceof SearchError ? err.message : `Couldn't search: ${(err as Error).message}`);
    } finally {
      if (current.current === controller) setBusy(false);
    }
  }

  // Search as you type, once typing pauses; a new search replaces one
  // still running, and clearing the box clears the results.
  const typed = useRef<number | undefined>(undefined);
  function change(value: string) {
    setTerm(value);
    const t = value.trim();
    // Same search (only spaces changed): leave it be.
    if (t === term.trim()) return;
    // What was shown, or is still loading, is for another term now: drop it.
    window.clearTimeout(typed.current);
    current.current?.abort();
    current.current = null;
    setBusy(false);
    setError(null);
    setResults(null);
    if (t.length >= MIN_CHARS) typed.current = window.setTimeout(() => void run(t), TYPING_PAUSE_MS);
  }
  useEffect(() => () => window.clearTimeout(typed.current), []);

  // Enter searches at once.
  function submit(e: FormEvent) {
    e.preventDefault();
    window.clearTimeout(typed.current);
    if (term.trim()) void run(term.trim());
  }

  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" ref={panel} tabIndex={-1} aria-label="Search" role="dialog">
        <header className="drawer-head">
          <h2>Search</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close search">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </header>

        {unavailable ? (
          <p className="muted">{unavailable}</p>
        ) : (
          <form className="setting" onSubmit={submit}>
            <label className="field">
              <span>Search messages in {roomDisplayName(client, room)}</span>
              <input type="search" value={term} onChange={(e) => change(e.target.value)} autoFocus />
            </label>
          </form>
        )}

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {results && (
          <section className="setting" aria-live="polite">
            <h3 className="member-heading">
              {results.hits.length === 0
                ? `Nothing found for “${results.term}”`
                : results.count !== undefined
                  ? `${results.count} ${results.count === 1 ? "match" : "matches"}`
                  : "Matches"}
            </h3>
            <ul className="member-list">
              {results.hits.map((h) => (
                <li key={h.id} className="search-hit">
                  <button
                    type="button"
                    className="search-hit-jump"
                    disabled={!onJump}
                    onClick={() => onJump?.(h.id)}
                    aria-label={`${senderName(room, h.sender)}, ${formatDay(h.ts)}, ${formatTime(h.ts)}: ${h.body}. Jump to this message`}
                  >
                  <Avatar id={h.sender} name={senderName(room, h.sender)} mxc={room.getMember(h.sender)?.getMxcAvatarUrl()} size={28} slot={memberColorSlot(room, h.sender, client.getUserId())} />
                  <span className="member-text">
                    <span className="member-name">
                      {senderName(room, h.sender)}{" "}
                      <span className="member-id">
                        {formatDay(h.ts)}, {formatTime(h.ts)}
                        {h.edited && " (edited)"}
                      </span>
                    </span>
                    <span className="search-body">{h.body}</span>
                  </span>
                  </button>
                </li>
              ))}
            </ul>
            {results.nextBatch && (
              <button className="btn btn-sm" disabled={busy} onClick={() => void run(results.term, results)}>
                {busy ? "Loading…" : "Older matches"}
              </button>
            )}
          </section>
        )}
        {busy && !results && <p className="muted">Searching…</p>}
      </aside>
    </>
  );
}
