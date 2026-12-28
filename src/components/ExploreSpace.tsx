import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { KnownMembership, type Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { joinListedRoom } from "../matrix/directory";
import { spaceDirectory, type DirectoryRoom } from "../matrix/spaces";
import { Avatar } from "./Avatar";

/**
 * A space's rooms and subspaces, all levels down, including those you
 * aren't in: join (or ask to join) them from here, or open those you're in.
 */
export function ExploreSpace({ space, onOpen, onClose }: { space: Room; onOpen(roomId: string): void; onClose(): void }) {
  const client = useClient();
  const [rooms, setRooms] = useState<DirectoryRoom[]>([]);
  const [next, setNext] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [joining, setJoining] = useState<Set<string>>(new Set());
  const [asked, setAsked] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Map<string, string>>(new Map());
  const [, bump] = useState(0);
  // Where each room can be joined through, gathered across pages.
  const routes = useRef(new Map<string, string[]>());
  // Which space's directory this is: an answer for an earlier one is dropped.
  const generation = useRef(0);

  const load = useCallback(
    async (from?: string) => {
      const mine = generation.current;
      setLoading(true);
      setLoadError(false);
      try {
        const page = await spaceDirectory(client, space.roomId, routes.current, from);
        if (mine !== generation.current) return;
        setRooms((had) => {
          const seen = new Set(had.map((r) => r.roomId));
          return [...had, ...page.rooms.filter((r) => !seen.has(r.roomId) && !!seen.add(r.roomId))];
        });
        setNext(page.next);
      } catch {
        if (mine === generation.current) setLoadError(true);
      } finally {
        if (mine === generation.current) setLoading(false);
      }
    },
    [client, space.roomId],
  );

  // A new space (or the first): start its directory afresh.
  useEffect(() => {
    generation.current++;
    routes.current = new Map();
    setRooms([]);
    setNext(undefined);
    setFailed(new Map());
    void load();
    return () => {
      generation.current++;
    };
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const membership = (id: string) => client.getRoom(id)?.getMyMembership();

  async function join(room: DirectoryRoom) {
    setJoining((s) => new Set(s).add(room.roomId));
    setFailed((m) => {
      const n = new Map(m);
      n.delete(room.roomId);
      return n;
    });
    try {
      const via = routes.current.get(room.roomId) ?? room.via;
      const inNow = await joinListedRoom(client, { ...room, via });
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
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label={`Rooms in ${space.name}`} onClick={onClose}>
      <div className="dialog explore" onClick={(e) => e.stopPropagation()}>
        <h2>Rooms in {space.name}</h2>
        <ul className="explore-list">
          {rooms.map((r) => {
            const m = membership(r.roomId);
            const waiting = asked.has(r.roomId) || m === KnownMembership.Knock;
            const busy = joining.has(r.roomId);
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
                  r.isSpace ? (
                    <span className="muted">Joined</span>
                  ) : (
                    <button className="btn btn-sm" onClick={() => onOpen(r.roomId)}>
                      Open
                    </button>
                  )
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
        {!loading && !loadError && !rooms.length && <p className="muted">This space has no rooms you can see.</p>}
        {loading && <p className="muted">Loading…</p>}
        {loadError && (
          <p className="form-error" role="alert">
            Couldn't load this space's rooms.{" "}
            <button className="btn btn-sm" onClick={() => void load(rooms.length ? next : undefined)}>
              Try again
            </button>
          </p>
        )}
        <div className="dialog-actions">
          {next && !loading && !loadError && (
            <button className="btn" onClick={() => void load(next)}>
              Show more
            </button>
          )}
          <button className="btn" onClick={onClose} autoFocus>
            Close
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
