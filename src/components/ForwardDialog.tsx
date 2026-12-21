import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { MatrixEvent } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { forwardTargets, forwardTo } from "../matrix/forward";
import { roomDisplayName } from "../matrix/roomName";
import { RoomAvatar } from "./Avatar";

type Status = "sending" | "sent" | "failed";

/** Forward a message: send a copy to each room or person you pick, one Send at a time, as Element does. */
export function ForwardDialog({ event, onClose }: { event: MatrixEvent; onClose(): void }) {
  const client = useClient();
  // The list as it was when opened, so rows don't move while you work down it.
  const rooms = useMemo(() => forwardTargets(client), [client]);
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState<Map<string, Status>>(new Map());

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const q = filter.trim().toLowerCase();
  const named = rooms.map((room) => ({ room, name: roomDisplayName(client, room) }));
  const shown = q ? named.filter((r) => r.name.toLowerCase().includes(q)) : named;

  async function send(roomId: string) {
    setStatus((m) => new Map(m).set(roomId, "sending"));
    try {
      await forwardTo(client, roomId, event);
      setStatus((m) => new Map(m).set(roomId, "sent"));
    } catch {
      setStatus((m) => new Map(m).set(roomId, "failed"));
    }
  }

  return createPortal(
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label="Forward message" onClick={onClose}>
      <div className="dialog explore" onClick={(e) => e.stopPropagation()}>
        <h2>Forward message</h2>
        <input
          className="search"
          type="search"
          placeholder="Search rooms and people"
          aria-label="Search rooms and people"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          autoFocus
        />
        <ul className="explore-list">
          {shown.map(({ room, name }) => {
            const s = status.get(room.roomId);
            return (
              <li key={room.roomId} className="explore-room">
                <RoomAvatar room={room} size={28} />
                <span className="explore-info">
                  <strong>{name}</strong>
                  {s === "failed" && (
                    <span className="form-error" role="alert">
                      Couldn't send. Try again.
                    </span>
                  )}
                </span>
                <button
                  className={`btn btn-sm ${s === "sent" ? "" : "btn-primary"}`}
                  onClick={() => void send(room.roomId)}
                  disabled={s === "sending" || s === "sent"}
                  aria-label={s === "sent" ? `Sent to ${name}` : `Send to ${name}`}
                >
                  {s === "sending" ? "Sending…" : s === "sent" ? "Sent" : "Send"}
                </button>
              </li>
            );
          })}
        </ul>
        {!shown.length && <p className="muted">{rooms.length ? "Nothing matches that search." : "You're not in any rooms yet."}</p>}
        <div className="dialog-actions">
          <button className="btn btn-sm" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
