import { useMemo, useState } from "react";
import { KnownMembership } from "matrix-js-sdk";
import { useClient, type RoomGroup, type RoomSummary } from "../matrix/hooks";
import { previewText, timelineKind } from "../matrix/events";
import { Avatar, RoomAvatar } from "./Avatar";
import { ErrorBoundary } from "./ErrorBoundary";
import { NewChat } from "./NewChat";

const GROUP_TITLES: Record<RoomGroup, string> = {
  invites: "Invites",
  favourites: "Favourites",
  people: "People",
  rooms: "Rooms",
  low: "Low priority",
};
const ORDER: RoomGroup[] = ["invites", "favourites", "people", "rooms", "low"];

interface Props {
  rooms: RoomSummary[];
  selectedId: string | null;
  onSelect(id: string): void;
  onOpenAppearance(): void;
  onSignOut(): void;
  /** The sign-in server's account page, for OAuth sessions. */
  accountUrl?: string;
}

export function Sidebar({ rooms, selectedId, onSelect, onOpenAppearance, onSignOut, accountUrl }: Props) {
  const client = useClient();
  const [filter, setFilter] = useState("");
  const [starting, setStarting] = useState(false);
  const me = client.getUser(client.getUserId()!);

  const groups = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const visible = q ? rooms.filter((r) => r.room.name.toLowerCase().includes(q)) : rooms;
    return ORDER.map((g) => ({ group: g, items: visible.filter((r) => r.group === g) })).filter((g) => g.items.length);
  }, [rooms, filter]);

  return (
    <nav className="sidebar" aria-label="Conversations">
      <header className="sidebar-head">
        <div className="sidebar-title">
          <span className="wordmark">Aether</span>
          <button className="icon-btn" onClick={() => setStarting(true)} title="New conversation" aria-label="New conversation">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round"/></svg>
          </button>
        </div>
        <input
          className="search"
          type="search"
          placeholder="Filter conversations"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter conversations"
        />
      </header>

      <div className="room-list">
        {groups.map(({ group, items }) => (
          <section key={group} className="room-group">
            <h2 className="room-group-title">{GROUP_TITLES[group]}</h2>
            <ul>
              {items.map((s) => (
                <ErrorBoundary key={s.room.roomId} fallback={<li className="room-row">{s.room.roomId}</li>}>
                  <RoomRow summary={s} selected={s.room.roomId === selectedId} onSelect={onSelect} />
                </ErrorBoundary>
              ))}
            </ul>
          </section>
        ))}
        {!groups.length && <p className="room-list-empty">{filter ? "No conversations match that filter." : "You're not in any rooms yet."}</p>}
      </div>

      {starting && (
        <NewChat
          onClose={() => setStarting(false)}
          onDone={(id) => {
            setStarting(false);
            onSelect(id);
          }}
        />
      )}

      <footer className="sidebar-foot">
        <Avatar id={client.getUserId()!} name={me?.displayName ?? client.getUserId()!} mxc={me?.avatarUrl} size={32} />
        <div className="me">
          <strong>{me?.displayName ?? client.getUserId()}</strong>
          <span>{client.getUserId()}</span>
        </div>
        {accountUrl && (
          <a className="icon-btn" href={accountUrl} target="_blank" rel="noreferrer noopener" title="Manage account" aria-label="Manage account">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="12" cy="9" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M5 19.5a7 7 0 0 1 14 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
          </a>
        )}
        <button className="icon-btn" onClick={onOpenAppearance} title="Appearance" aria-label="Appearance">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor"/></svg>
        </button>
        <button className="icon-btn" onClick={onSignOut} title="Sign out" aria-label="Sign out">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
      </footer>
    </nav>
  );
}

function RoomRow({ summary, selected, onSelect }: { summary: RoomSummary; selected: boolean; onSelect(id: string): void }) {
  const client = useClient();
  const { room, unread, highlight } = summary;
  const invite = room.getMyMembership() === KnownMembership.Invite;
  const last = [...room.getLiveTimeline().getEvents()].reverse().find((e) => timelineKind(e) === "message");

  return (
    <li>
      <button
        className={`room-row ${selected ? "selected" : ""} ${unread ? "unread" : ""}`}
        onClick={() => onSelect(room.roomId)}
        aria-current={selected ? "page" : undefined}
      >
        <RoomAvatar room={room} size={38} />
        <span className="room-row-text">
          <span className="room-row-name">{room.name}</span>
          <span className="room-row-preview">{invite ? "Invited you" : previewText(last)}</span>
        </span>
        {unread > 0 && <span className={`badge ${highlight ? "badge-hl" : ""}`}>{unread > 99 ? "99+" : unread}</span>}
      </button>
      {invite && selected && (
        <div className="invite-actions">
          <button className="btn btn-primary btn-sm" onClick={() => client.joinRoom(room.roomId)}>Join</button>
          <button className="btn btn-sm" onClick={() => client.leave(room.roomId)}>Decline</button>
        </div>
      )}
    </li>
  );
}
