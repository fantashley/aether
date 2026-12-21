import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { KnownMembership } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { joinPublicRoom, searchPublicRooms, type PublicRoom } from "../matrix/directory";
import { Avatar } from "./Avatar";

/** How long typing pauses before searching. */
export const SEARCH_DELAY_MS = 300;

/**
 * Your homeserver's public rooms, as Element's "Explore rooms": search them,
 * join one (or ask to, where it takes asking), or open one you're in.
 */
export function ExploreDirectory({ onOpen, onClose }: { onOpen(roomId: string): void; onClose(): void }) {
  const client = useClient();
  const [term, setTerm] = useState("");
  const [rooms, setRooms] = useState<PublicRoom[]>([]);
  const [next, setNext] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [joining, setJoining] = useState<Set<string>>(new Set());
  const [asked, setAsked] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Map<string, string>>(new Map());
  const [, bump] = useState(0);
  // Each search (and each page of it) is answered only while it's the latest.
  const generation = useRef(0);
  const searched = useRef("");
  // The request last made, so Try again repeats exactly it.
  const last = useRef<{ search: string; from?: string }>({ search: "" });

  async function load(search: string, from?: string) {
    const mine = ++generation.current;
    searched.current = search;
    last.current = { search, from };
    setLoading(true);
    setLoadError(false);
    try {
      const page = await searchPublicRooms(client, search, from);
      if (mine !== generation.current) return;
      setRooms((had) => {
        const base = from ? had : [];
        const seen = new Set(base.map((r) => r.roomId));
        return [...base, ...page.rooms.filter((r) => !seen.has(r.roomId) && !!seen.add(r.roomId))];
      });
      setNext(page.next);
    } catch {
      if (mine !== generation.current) return;
      setLoadError(true);
      // A new search that failed shows nothing of the one before it.
      if (!from) {
        setRooms([]);
        setNext(undefined);
      }
    } finally {
      if (mine === generation.current) setLoading(false);
    }
  }

  // Search as you type, once typing pauses (at once for the first list).
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      void load(term);
      return;
    }
    const t = setTimeout(() => void load(term), SEARCH_DELAY_MS);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- searches on the term alone
  }, [term]);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const membership = (id: string) => client.getRoom(id)?.getMyMembership();

  async function join(room: PublicRoom) {
    setJoining((s) => new Set(s).add(room.roomId));
    setFailed((m) => {
      const n = new Map(m);
      n.delete(room.roomId);
      return n;
    });
    try {
      const inNow = await joinPublicRoom(client, room);
      if (!inNow) setAsked((s) => new Set(s).add(room.roomId));
      bump((n) => n + 1);
    } catch (err) {
      const code = (err as { errcode?: string }).errcode;
      setFailed((m) =>
        new Map(m).set(
          room.roomId,
          code === "M_FORBIDDEN" ? (room.askToJoin ? "This room didn't let you ask to join." : "This room didn't let you join.") : "Couldn't join. Try again.",
        ),
      );
    } finally {
      setJoining((s) => {
        const n = new Set(s);
        n.delete(room.roomId);
        return n;
      });
    }
  }

  return createPortal(
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label="Explore public rooms" onClick={onClose}>
      <div className="dialog explore" onClick={(e) => e.stopPropagation()}>
        <h2>Explore public rooms</h2>
        <input
          className="search"
          type="search"
          placeholder="Search rooms by name or topic"
          aria-label="Search public rooms"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
          autoFocus
        />
        <ul className="explore-list" aria-busy={loading}>
          {rooms.map((r) => {
            const m = membership(r.roomId);
            const busy = joining.has(r.roomId);
            const waiting = asked.has(r.roomId) || m === KnownMembership.Knock;
            return (
              <li key={r.roomId} className="explore-room">
                <Avatar id={r.roomId} name={r.name} mxc={r.avatarUrl ?? null} size={36} />
                <div className="explore-info">
                  <strong>
                    {r.name}
                    {r.isSpace && <span className="explore-tag">Space</span>}
                  </strong>
                  {r.topic && <span className="explore-topic">{r.topic}</span>}
                  <span className="muted">
                    {r.members === 1 ? "1 member" : `${r.members} members`}
                    {r.alias ? ` · ${r.alias}` : ""}
                  </span>
                  {failed.get(r.roomId) && (
                    <span className="form-error" role="alert">
                      {failed.get(r.roomId)}
                    </span>
                  )}
                </div>
                {m === KnownMembership.Join ? (
                  <button className="btn btn-sm" onClick={() => onOpen(r.roomId)}>
                    Open
                  </button>
                ) : waiting ? (
                  <span className="muted" role="status">
                    Asked to join
                  </span>
                ) : (
                  <button className="btn btn-sm btn-primary" onClick={() => void join(r)} disabled={busy} aria-label={`${r.askToJoin ? "Ask to join" : "Join"} ${r.name}`}>
                    {busy ? (r.askToJoin ? "Asking…" : "Joining…") : r.askToJoin ? "Ask to join" : "Join"}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
        {!loading && !loadError && !rooms.length && (
          <p className="muted">{searched.current.trim() ? "No public rooms match that." : "Your server lists no public rooms."}</p>
        )}
        {loading && <p className="muted">{rooms.length ? "Loading more…" : "Searching…"}</p>}
        {loadError && (
          <p className="form-error" role="alert">
            Couldn't load public rooms.{" "}
            <button className="btn btn-sm" onClick={() => void load(last.current.search, last.current.from)}>
              Try again
            </button>
          </p>
        )}
        <div className="dialog-actions">
          {next && !loading && !loadError && (
            <button className="btn" onClick={() => void load(searched.current, next)}>
              Show more
            </button>
          )}
          <button className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
