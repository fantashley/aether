import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Room } from "matrix-js-sdk";
import { useClient, useRoomState } from "../matrix/hooks";
import { memberColorSlot } from "../matrix/events";
import { inviteToRoom, useMembers, type Member } from "../matrix/members";
import { inviteSharesHistory } from "../matrix/roomSettings";
import { StartError } from "../matrix/rooms";
import { Avatar } from "./Avatar";

/** The room's members, and inviting someone (when you may). */
export function MembersPanel({ room, onClose, onOpenPerson }: { room: Room; onClose(): void; onOpenPerson?(userId: string): void }) {
  const client = useClient();
  const members = useMembers(client, room);
  const panel = useRef<HTMLElement>(null);
  const me = client.getUserId();
  const canInvite = !!me && room.canInvite(me);

  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" ref={panel} tabIndex={-1} aria-label="People" role="dialog">
        <header className="drawer-head">
          <h2>People</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close people">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </header>

        {canInvite && <InviteForm room={room} />}

        {members.status === "loading" && <p className="muted">Loading people…</p>}
        {members.status === "failed" && (
          <p className="form-error" role="alert">
            Couldn't load the people here.{" "}
            <button className="btn-link" onClick={members.retry}>
              Try again
            </button>
          </p>
        )}
        {members.status === "ready" && (
          <>
            <MemberList room={room} title={`In the room (${members.joined.length})`} members={members.joined} me={me} onOpen={onOpenPerson} />
            {members.invited.length > 0 && (
              <MemberList room={room} title={`Invited (${members.invited.length})`} members={members.invited} me={me} onOpen={onOpenPerson} />
            )}
          </>
        )}
      </aside>
    </>
  );
}

function MemberList({
  room,
  title,
  members,
  me,
  onOpen,
}: {
  room: Room;
  title: string;
  members: Member[];
  me: string | null;
  onOpen?(userId: string): void;
}) {
  return (
    <section className="setting">
      <h3 className="member-heading">{title}</h3>
      <ul className="member-list">
        {members.map((m) => (
          <li key={m.userId}>
            <button type="button" className="member" onClick={() => onOpen?.(m.userId)} disabled={!onOpen}>
            <Avatar id={m.userId} name={m.name} mxc={m.avatar} size={32} slot={memberColorSlot(room, m.userId, me)} />
            <span className="member-text">
              <span className="member-name">
                {m.name}
                {m.userId === me && <span className="muted"> (you)</span>}
              </span>
              <span className="member-id">{m.userId}</span>
            </span>
            {m.role && <span className="pill">{m.role}</span>}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function InviteForm({ room, autoFocus }: { room: Room; autoFocus?: boolean }) {
  const client = useClient();
  useRoomState(room);
  const [who, setWho] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!who.trim() || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const invited = await inviteToRoom(client, room, who);
      setWho("");
      setMessage({ error: false, text: `Invited ${invited}.` });
    } catch (err) {
      const text = err instanceof StartError ? err.message : `Couldn't invite them: ${(err as Error).message}`;
      setMessage({ error: true, text });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="setting invite-form" onSubmit={submit}>
      <label>
        Invite someone
        <span className="invite-row">
          <input value={who} onChange={(e) => setWho(e.target.value)} placeholder="@name:server" spellCheck={false} disabled={busy} autoFocus={autoFocus} />
          <button className="btn btn-primary btn-sm" disabled={!who.trim() || busy}>
            {busy ? "Inviting…" : "Invite"}
          </button>
        </span>
      </label>
      {inviteSharesHistory(room) && <p className="muted">People you invite can read earlier messages here, encrypted ones too.</p>}
      {message && (
        <p className={message.error ? "form-error" : "muted"} role={message.error ? "alert" : "status"}>
          {message.text}
        </p>
      )}
    </form>
  );
}
