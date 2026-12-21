import { useEffect, useRef, useState } from "react";
import { KnownMembership, RoomMemberEvent, type MatrixClient, type Room, type RoomMember } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { memberColorSlot } from "../matrix/events";
import { startDm, StartError } from "../matrix/rooms";
import { Avatar } from "./Avatar";
import { useNavigate } from "./navigate";

/** What we know of a person's encryption: verified or not, and how many sessions. */
type Trust = { status: "loading" } | { status: "unknown" } | { status: "ready"; verified: boolean; sessions: number };

/** Whether `userId` is cross-signing verified, and how many sessions they have. */
async function trustOf(client: MatrixClient, userId: string): Promise<Trust> {
  const crypto = client.getCrypto();
  if (!crypto) return { status: "unknown" };
  const [verification, devices] = await Promise.all([
    crypto.getUserVerificationStatus(userId),
    crypto.getUserDeviceInfo([userId], true),
  ]);
  return { status: "ready", verified: verification.isCrossSigningVerified(), sessions: devices.get(userId)?.size ?? 0 };
}

/** Where they stand in the room: a role only while they're in it. */
function standingOf(member: RoomMember | null): string {
  switch (member?.membership) {
    case KnownMembership.Join:
      return member.powerLevel >= 100 ? "Admin" : member.powerLevel >= 50 ? "Moderator" : "Member";
    case KnownMembership.Invite:
      return "Invited";
    case KnownMembership.Ban:
      return "Banned";
    case KnownMembership.Knock:
      return "Asked to join";
    default:
      return "Not in this room";
  }
}

/**
 * A person's details, as seen from this room: who they are, their role
 * here, whether they're verified, and ways to reach them.
 * `onBack`, if given, returns to where they were chosen (the People list).
 */
export function PersonPanel({
  room,
  userId,
  onClose,
  onBack,
  onMention,
}: {
  room: Room;
  userId: string;
  onClose(): void;
  onBack?(): void;
  /** Mention them in the message being written (by the name the room knows them by). */
  onMention?(userId: string, name: string): void;
}) {
  const client = useClient();
  const navigate = useNavigate();
  const panel = useRef<HTMLElement>(null);
  const me = client.getUserId();
  const isMe = userId === me;

  // Their membership here, kept current (a name or avatar change).
  const [, bump] = useState(0);
  useEffect(() => {
    const onChange = (_e: unknown, m: { userId: string }) => m.userId === userId && bump((n) => n + 1);
    client.on(RoomMemberEvent.Name, onChange);
    client.on(RoomMemberEvent.PowerLevel, onChange);
    client.on(RoomMemberEvent.Membership, onChange);
    return () => {
      client.off(RoomMemberEvent.Name, onChange);
      client.off(RoomMemberEvent.PowerLevel, onChange);
      client.off(RoomMemberEvent.Membership, onChange);
    };
  }, [client, userId]);
  const member = room.getMember(userId);
  const name = member?.name || userId;

  const [trust, setTrust] = useState<Trust>({ status: "loading" });
  useEffect(() => {
    let live = true;
    setTrust({ status: "loading" });
    trustOf(client, userId).then(
      (t) => live && setTrust(t),
      () => live && setTrust({ status: "unknown" }),
    );
    return () => {
      live = false;
    };
  }, [client, userId]);

  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);
  const [opening, setOpening] = useState(false);
  async function message() {
    setOpening(true);
    setNote(null);
    try {
      const roomId = await startDm(client, userId);
      onClose();
      navigate({ roomId });
    } catch (err) {
      setNote({ error: true, text: err instanceof StartError ? err.message : "Couldn't open a conversation with them." });
    } finally {
      setOpening(false);
    }
  }
  function copyLink() {
    void navigator.clipboard?.writeText(`https://matrix.to/#/${encodeURIComponent(userId)}`).then(
      () => setNote({ error: false, text: "Link copied." }),
      () => setNote({ error: true, text: "Couldn't copy the link." }),
    );
  }

  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && (onBack ?? onClose)();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, onBack]);

  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer person" ref={panel} tabIndex={-1} aria-label={name} role="dialog">
        <header className="drawer-head">
          {onBack ? (
            <button className="icon-btn" onClick={onBack} aria-label="Back to people">
              <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M15 6l-6 6 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
            </button>
          ) : (
            <span />
          )}
          <button className="icon-btn" onClick={onClose} aria-label="Close">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </header>

        <div className="person-card">
          <Avatar id={userId} name={name} mxc={member?.getMxcAvatarUrl()} size={96} slot={memberColorSlot(room, userId, me)} />
          <h2 className="person-name">
            {name}
            {isMe && <span className="muted"> (you)</span>}
          </h2>
          <p className="person-id">{userId}</p>
          <p className="person-facts">
            <span className="pill">{standingOf(member)}</span>
            {trust.status === "ready" && (
              <span className={`pill ${trust.verified ? "pill-ok" : ""}`}>{trust.verified ? "Verified" : "Not verified"}</span>
            )}
          </p>
          {trust.status === "ready" && (
            <p className="muted person-sessions">
              {trust.sessions === 1 ? "1 session" : `${trust.sessions} sessions`}
            </p>
          )}
        </div>

        <div className="person-actions">
          {!isMe && (
            <button className="btn btn-primary btn-sm" onClick={message} disabled={opening}>
              {opening ? "Opening…" : "Message"}
            </button>
          )}
          {onMention && (
            <button className="btn btn-sm" onClick={() => onMention(userId, room.getMember(userId)?.name ?? userId)}>
              Mention
            </button>
          )}
          <button className="btn btn-sm" onClick={copyLink}>
            Copy link
          </button>
        </div>
        {note && (
          <p className={note.error ? "form-error" : "muted"} role={note.error ? "alert" : "status"}>
            {note.text}
          </p>
        )}
      </aside>
    </>
  );
}
