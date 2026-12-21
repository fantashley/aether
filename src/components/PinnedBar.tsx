import { useState } from "react";
import type { Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { usePinnedEvent } from "../matrix/pins";
import { previewText, senderName } from "../matrix/events";
import { ContextMenu } from "./ContextMenu";
import { useIgnoredUsers } from "../matrix/ignore";

/**
 * The room's pinned messages, in a bar under its header, as in Element:
 * the newest pin first; choosing it jumps to the message and moves on to
 * the next older pin. "All" lists them all.
 */
export function PinnedBar({ room, ids, onJump }: { room: Room; ids: string[]; onJump(eventId: string): void }) {
  // Counted from the newest pin; a new newest pin starts over from it.
  const [back, setBack] = useState(0);
  const newest = ids[ids.length - 1];
  const [shownNewest, setShownNewest] = useState(newest);
  if (shownNewest !== newest) {
    setShownNewest(newest);
    setBack(0);
  }
  const [list, setList] = useState<{ x: number; y: number; from: HTMLElement } | null>(null);
  if (!ids.length) return null;
  const at = Math.min(back, ids.length - 1);
  const id = ids[ids.length - 1 - at];
  return (
    <div className="pinned-bar" role="region" aria-label="Pinned messages">
      <button
        className="pinned-current"
        onClick={() => {
          onJump(id);
          setBack((at + 1) % ids.length);
        }}
      >
        <span className="pinned-label">
          Pinned{ids.length > 1 && <span className="muted"> · {at + 1} of {ids.length}</span>}
        </span>
        {/* Its own for each pin: what one fetched never shows for another, or for itself after a deletion it missed. */}
        <PinnedPreview key={id} room={room} eventId={id} />
      </button>
      {ids.length > 1 && (
        <button
          className="btn btn-sm"
          aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setList({ x: r.left, y: r.bottom + 4, from: e.currentTarget });
          }}
        >
          All {ids.length}
        </button>
      )}
      {list && (
        <ContextMenu
          x={list.x}
          y={list.y}
          label="Pinned messages"
          returnFocus={list.from}
          onClose={() => setList(null)}
          items={[...ids].reverse().map((pin) => ({
            key: pin,
            label: <PinnedPreview room={room} eventId={pin} />,
            onSelect: () => onJump(pin),
          }))}
        />
      )}
    </div>
  );
}

function PinnedPreview({ room, eventId }: { room: Room; eventId: string }) {
  const client = useClient();
  const event = usePinnedEvent(client, room, eventId);
  const ignored = useIgnoredUsers(client);
  if (!event) return <span className="pinned-text muted">Loading…</span>;
  if (event === "gone") return <span className="pinned-text muted">A message that can't be shown</span>;
  if (ignored.has(event.getSender() ?? "")) return <span className="pinned-text muted">A message from someone you've ignored</span>;
  return (
    <span className="pinned-text">
      <strong>{senderName(room, event.getSender() ?? "")}:</strong> {previewText(event)}
    </span>
  );
}
