import { useEffect, useRef, useState } from "react";
import { EventType, KnownMembership, RoomMemberEvent, RoomStateEvent, type MatrixClient, type MatrixEvent, type Room, type RoomMember, type RoomState } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { memberColorSlot } from "../matrix/events";
import { startDm, StartError } from "../matrix/rooms";
import { setIgnored, Unconfirmed, useIgnored } from "../matrix/ignore";
import { ROLES, levelOf, powersOver } from "../matrix/moderation";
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
    // Anyone's level (yours included) can change what you may do here.
    const onLevel = (_e: unknown, m: { roomId: string }) => m.roomId === room.roomId && bump((n) => n + 1);
    // The room's thresholds (kick, ban, who may change levels) and creators.
    const onState = (e: MatrixEvent, state: RoomState) =>
      state.roomId === room.roomId && (e.getType() === EventType.RoomPowerLevels || e.getType() === EventType.RoomCreate) && bump((n) => n + 1);
    client.on(RoomMemberEvent.Name, onChange);
    client.on(RoomMemberEvent.PowerLevel, onLevel);
    client.on(RoomStateEvent.Events, onState);
    client.on(RoomMemberEvent.Membership, onChange);
    return () => {
      client.off(RoomMemberEvent.Name, onChange);
      client.off(RoomMemberEvent.PowerLevel, onLevel);
      client.off(RoomStateEvent.Events, onState);
      client.off(RoomMemberEvent.Membership, onChange);
    };
  }, [client, userId, room.roomId]);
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
          {!isMe && <IgnoreButton userId={userId} name={name} onNote={setNote} />}
        </div>
        {note && (
          <p className={note.error ? "form-error" : "muted"} role={note.error ? "alert" : "status"}>
            {note.text}
          </p>
        )}
        <Moderation room={room} userId={userId} name={name} />
      </aside>
    </>
  );
}

type Action = { kind: "kick" } | { kind: "ban" } | { kind: "level"; level: number };

/** For moderators: their role, and removing or banning them, as your own level allows. */
function Moderation({ room, userId, name }: { room: Room; userId: string; name: string }) {
  const client = useClient();
  const me = client.getUserId();
  const powers = powersOver(room, me, userId);
  const level = levelOf(room, userId);
  const [asking, setAsking] = useState<Action | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);
  if (!powers.kick && !powers.ban && !powers.unban && !powers.setLevels) return null;

  const self = userId === me;
  const roleName = (lv: number) => ROLES.find((r) => r.level === lv)?.label ?? `Custom (${lv})`;
  // The levels to offer: those you may give, and theirs now.
  const offered = powers.setLevels ? [...new Set([...powers.setLevels, level])].sort((a, b) => a - b) : [];

  async function run(what: () => Promise<unknown>, done: string, failed: string) {
    setBusy(true);
    setNote(null);
    try {
      await what();
      setAsking(null);
      setReason("");
      setNote({ error: false, text: done });
    } catch {
      setNote({ error: true, text: failed });
    } finally {
      setBusy(false);
    }
  }
  function confirm() {
    if (!asking) return;
    const why = reason.trim() || undefined;
    if (asking.kind === "kick") void run(() => client.kick(room.roomId, userId, why), `Removed ${name}.`, "Couldn't remove them. Try again.");
    else if (asking.kind === "ban") void run(() => client.ban(room.roomId, userId, why), `Banned ${name}.`, "Couldn't ban them. Try again.");
    else {
      const lv = asking.level;
      void run(() => client.setPowerLevel(room.roomId, userId, lv), `${self ? "You're" : `${name} is`} now ${roleName(lv)}.`, "Couldn't change the role. Try again.");
    }
  }
  function chooseLevel(lv: number) {
    if (lv === level) return;
    const myLevel = me ? levelOf(room, me) : 0;
    // Lowering yourself, or raising someone to your own level, can't be undone by you: ask.
    if (self || lv >= myLevel) setAsking({ kind: "level", level: lv });
    else void run(() => client.setPowerLevel(room.roomId, userId, lv), `${name} is now ${roleName(lv)}.`, "Couldn't change the role. Try again.");
  }

  const title = !asking ? "" : asking.kind === "level" ? `Make ${self ? "yourself" : name} ${roleName(asking.level)}?` : asking.kind === "kick" ? `Remove ${name}?` : `Ban ${name}?`;
  const text = !asking
    ? ""
    : asking.kind === "kick"
      ? "They'll leave the room. They can come back if it's open to them, or if they're invited again."
      : asking.kind === "ban"
        ? "They'll leave the room and can't come back until they're unbanned."
        : self
          ? "You won't be able to raise yourself back: someone above you would have to."
          : "They'll have the same power as you, so you won't be able to undo this.";

  return (
    <section className="person-moderation" aria-label="Moderation">
      <h3>Moderation</h3>
      {powers.setLevels && (
        <label className="person-role">
          <span>Role</span>
          <select value={level} disabled={busy} onChange={(e) => chooseLevel(Number(e.target.value))}>
            {offered.map((lv) => (
              <option key={lv} value={lv} disabled={!powers.setLevels!.includes(lv)}>
                {roleName(lv)}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="person-actions">
        {powers.kick && (
          <button className="btn btn-sm btn-danger" onClick={() => setAsking({ kind: "kick" })} disabled={busy}>
            Remove…
          </button>
        )}
        {powers.ban && (
          <button className="btn btn-sm btn-danger" onClick={() => setAsking({ kind: "ban" })} disabled={busy}>
            Ban…
          </button>
        )}
        {powers.unban && (
          <button className="btn btn-sm" onClick={() => void run(() => client.unban(room.roomId, userId), `Unbanned ${name}.`, "Couldn't unban them. Try again.")} disabled={busy}>
            Unban
          </button>
        )}
      </div>
      {note && !asking && (
        <p className={note.error ? "form-error" : "muted"} role={note.error ? "alert" : "status"}>
          {note.text}
        </p>
      )}
      {asking && (
        <ConfirmDialog
          title={title}
          text={text}
          action={asking.kind === "kick" ? "Remove" : asking.kind === "ban" ? "Ban" : "Change role"}
          danger={asking.kind !== "level"}
          busy={busy}
          error={note?.error ? note.text : null}
          reason={asking.kind === "level" ? undefined : { value: reason, set: setReason }}
          onCancel={() => {
            setAsking(null);
            setReason("");
            setNote(null);
          }}
          onConfirm={confirm}
        />
      )}
    </section>
  );
}

/**
 * Ignore a person, as in Element: their messages and invitations are hidden
 * everywhere. Asks first, since the server then drops what they sent from
 * your view. Unignoring needs no asking.
 */
function IgnoreButton({ userId, name, onNote }: { userId: string; name: string; onNote(note: { error: boolean; text: string } | null): void }) {
  const client = useClient();
  const ignored = useIgnored(client, userId);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function change(to: boolean) {
    setBusy(true);
    setError(null);
    onNote(null);
    try {
      await setIgnored(client, userId, to);
      setAsking(false);
      onNote({ error: false, text: to ? `Ignoring ${name}.` : `No longer ignoring ${name}.` });
    } catch (err) {
      const text =
        err instanceof Unconfirmed
          ? "Your server hasn't confirmed it yet. It may still go through."
          : to
            ? "Couldn't ignore them. Try again."
            : "Couldn't stop ignoring them. Try again.";
      if (to) setError(text);
      else onNote({ error: true, text });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {ignored ? (
        <button className="btn btn-sm" onClick={() => void change(false)} disabled={busy}>
          {busy ? "Working…" : "Unignore"}
        </button>
      ) : (
        <button className="btn btn-sm" onClick={() => setAsking(true)} disabled={busy}>
          Ignore
        </button>
      )}
      {asking && (
        <ConfirmDialog
          title={`Ignore ${name}?`}
          text="You won't see their messages or invitations anywhere. Messages they've already sent are hidden too, and stay hidden until you stop ignoring them."
          action="Ignore"
          danger
          busy={busy}
          error={error}
          onCancel={() => {
            setAsking(false);
            setError(null);
          }}
          onConfirm={() => void change(true)}
        />
      )}
    </>
  );
}

/** Asks before a moderation action, optionally with a reason. Escape cancels unless busy. */
function ConfirmDialog({
  title,
  text,
  action,
  danger,
  busy,
  error,
  reason,
  onCancel,
  onConfirm,
}: {
  title: string;
  text: string;
  action: string;
  danger: boolean;
  busy: boolean;
  error: string | null;
  reason?: { value: string; set(v: string): void };
  onCancel(): void;
  onConfirm(): void;
}) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!busy) onCancel();
    };
    // Before the panel's own Escape (which would close it).
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [busy, onCancel]);
  return (
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label={title}>
      <form
        className="dialog dialog-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) onConfirm();
        }}
      >
        <h2>{title}</h2>
        <p className="muted">{text}</p>
        {reason && (
          <label>
            Reason (optional; they'll see it)
            <input value={reason.value} onChange={(e) => reason.set(e.target.value)} disabled={busy} maxLength={500} />
          </label>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onCancel} disabled={busy} autoFocus={!reason}>
            Cancel
          </button>
          <button type="submit" className={`btn ${danger ? "btn-danger" : "btn-primary"}`} disabled={busy}>
            {busy ? "Working…" : action}
          </button>
        </div>
      </form>
    </div>
  );
}
