import type { Room } from "matrix-js-sdk";
import { RoomAvatar } from "./Avatar";

export interface SpaceItem {
  space: Room;
  name: string;
  unread: number;
  highlight: number;
}

interface Props {
  spaces: SpaceItem[];
  /** The chosen space, or null for Home. */
  current: string | null;
  homeUnread: number;
  homeHighlight: number;
  onChoose(id: string | null): void;
}

function Badge({ unread, highlight }: { unread: number; highlight: number }) {
  if (!unread) return null;
  return <span className={`space-badge ${highlight ? "highlight" : ""}`}>{unread > 99 ? "99+" : unread}</span>;
}

/** Home, then one button per top-level space: choosing one narrows the room list to it. */
export function SpaceRail({ spaces, current, homeUnread, homeHighlight, onChoose }: Props) {
  return (
    <div className="space-rail" role="toolbar" aria-label="Spaces" aria-orientation="vertical">
      <button
        className={`space-btn home ${current === null ? "active" : ""}`}
        onClick={() => onChoose(null)}
        aria-pressed={current === null}
        aria-label="Home: all rooms"
        data-tip="Home"
      >
        <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M4.5 11L12 4.5l7.5 6.5M6.5 9.5V19h11V9.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
        <Badge unread={homeUnread} highlight={homeHighlight} />
      </button>
      <span className="space-rail-rule" aria-hidden />
      {spaces.map((s) => (
        <button
          key={s.space.roomId}
          className={`space-btn ${current === s.space.roomId ? "active" : ""}`}
          onClick={() => onChoose(s.space.roomId)}
          aria-pressed={current === s.space.roomId}
          aria-label={s.unread ? `${s.name}, ${s.unread} unread` : s.name}
          data-tip={s.name}
        >
          <RoomAvatar room={s.space} size={36} />
          <Badge unread={s.unread} highlight={s.highlight} />
        </button>
      ))}
    </div>
  );
}
