import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { addableRooms, addToSpace } from "../matrix/spaces";
import { RoomAvatar } from "./Avatar";

/** Pick rooms you're in to add to a space. */
export function AddRooms({ space, onClose }: { space: Room; onClose(): void }) {
  const client = useClient();
  // The list as it was when opened: rooms don't jump about while you pick.
  const rooms = useMemo(() => addableRooms(client, space), [client, space]);
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const q = filter.trim().toLowerCase();
  const shown = q ? rooms.filter((r) => r.name.toLowerCase().includes(q)) : rooms;

  function toggle(id: string) {
    setPicked((had) => {
      const next = new Set(had);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function add() {
    setBusy(true);
    setError(null);
    // In list order, one at a time; those added leave the selection.
    const failed: string[] = [];
    for (const r of rooms.filter((r) => picked.has(r.roomId))) {
      try {
        await addToSpace(client, space.roomId, r.roomId);
        setPicked((had) => {
          const next = new Set(had);
          next.delete(r.roomId);
          return next;
        });
      } catch {
        failed.push(r.name);
      }
    }
    setBusy(false);
    if (!failed.length) onClose();
    else setError(`Couldn't add ${failed.length === 1 ? failed[0] : `${failed.length} rooms`}. They're still ticked: try again.`);
  }

  return createPortal(
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label={`Add rooms to ${space.name}`} onClick={() => !busy && onClose()}>
      <div className="dialog explore" onClick={(e) => e.stopPropagation()}>
        <h2>Add rooms to {space.name}</h2>
        <input
          className="search"
          type="search"
          placeholder="Filter rooms"
          aria-label="Filter rooms"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          autoFocus
        />
        <ul className="explore-list">
          {shown.map((r) => (
            <li key={r.roomId}>
              <label className="explore-room add-room">
                <input type="checkbox" checked={picked.has(r.roomId)} onChange={() => toggle(r.roomId)} disabled={busy} />
                <RoomAvatar room={r} size={28} />
                <span className="explore-info">
                  <strong>{r.name}</strong>
                </span>
              </label>
            </li>
          ))}
        </ul>
        {!shown.length && <p className="muted">{rooms.length ? "No rooms match that filter." : "Every room you're in is already in this space."}</p>}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button className="btn btn-sm" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn btn-sm btn-primary" onClick={() => void add()} disabled={busy || !picked.size}>
            {busy ? "Adding…" : picked.size > 1 ? `Add ${picked.size} rooms` : "Add"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
