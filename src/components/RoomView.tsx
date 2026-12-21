import { useCallback, useEffect, useRef, useState, type UIEvent } from "react";
import { quoteText } from "../matrix/quote";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { Direction, EventType, KnownMembership, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient, useTimeline, useTypingMembers } from "../matrix/hooks";
import { canEdit, editableBody, describeState, formatDay, sameDay, timelineKind } from "../matrix/events";
import { RoomAvatar } from "./Avatar";
import { Message } from "./Message";
import { Composer } from "./Composer";
import { MembersPanel } from "./MembersPanel";
import { RoomSettingsPanel } from "./RoomSettingsPanel";
import { SearchPanel } from "./SearchPanel";
import { encryptionUnavailable } from "../matrix/crypto";
import { ErrorBoundary } from "./ErrorBoundary";

const GROUP_WINDOW_MS = 5 * 60_000;

export function RoomView({ room, onBack }: { room: Room; onBack(): void }) {
  const client = useClient();
  useRoomNames();
  const name = roomDisplayName(client, room);
  const events = useTimeline(client, room);
  const typing = useTypingMembers(client, room);
  const [replyTo, setReplyTo] = useState<MatrixEvent | null>(null);
  const [editing, setEditing] = useState<MatrixEvent | null>(null);
  const [quote, setQuote] = useState<{ text: string } | null>(null);
  const quoteMessage = useCallback((e: MatrixEvent) => setQuote({ text: quoteText(editableBody(e)) }), []);
  // Replying and editing are one at a time.
  const reply = useCallback((e: MatrixEvent) => {
    setEditing(null);
    setReplyTo(e);
  }, []);
  const startEdit = useCallback((e: MatrixEvent | null) => {
    if (e) setReplyTo(null);
    setEditing(e);
  }, []);
  const editLast = useCallback(() => {
    const me = client.getUserId();
    for (let i = events.length - 1; i >= 0; i--) {
      if (canEdit(events[i], me)) {
        startEdit(events[i]);
        return true;
      }
    }
    return false;
  }, [client, events, startEdit]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  // After a failed scrollback, stop paginating by itself until the person asks.
  const [olderFailed, setOlderFailed] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [showPeople, setShowPeople] = useState(false);
  const closePeople = useCallback(() => setShowPeople(false), []);
  const [showSettings, setShowSettings] = useState(false);
  const closeSettings = useCallback(() => setShowSettings(false), []);
  const [showSearch, setShowSearch] = useState(false);
  const closeSearch = useCallback(() => setShowSearch(false), []);
  const scroller = useRef<HTMLDivElement>(null);

  const canLoadOlder = room.getLiveTimeline().getPaginationToken(Direction.Backward) !== null;

  const loadOlder = useCallback(
    async (retry = false) => {
      if (loadingOlder || !canLoadOlder || (olderFailed && !retry)) return;
      setOlderFailed(false);
      setLoadingOlder(true);
      try {
        await client.scrollback(room, 40);
      } catch {
        setOlderFailed(true);
      } finally {
        setLoadingOlder(false);
      }
    },
    [client, room, loadingOlder, canLoadOlder, olderFailed],
  );

  // Short rooms: keep paginating until the viewport is filled.
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollHeight <= el.clientHeight + 40) void loadOlder();
  }, [events.length, loadOlder]);

  // Read receipt for the newest real event, but only once it has actually
  // been seen: window visible and focused, and the timeline scrolled to the bottom.
  const newest = [...events].reverse().find((e) => e.getId() && !e.getId()!.startsWith("~") && !e.status);
  const lastReceipt = useRef<string | null>(null);
  const markRead = useCallback(() => {
    if (!newest || newest.getSender() === client.getUserId()) return;
    if (document.visibilityState !== "visible" || !document.hasFocus()) return;
    const el = scroller.current;
    // The scroller is column-reverse: scrollTop is 0 at the bottom, negative going up.
    if (!el || Math.abs(el.scrollTop) > 80) return;
    const id = newest.getId()!;
    if (lastReceipt.current === id) return;
    lastReceipt.current = id;
    client.sendReadReceipt(newest).catch(() => {
      if (lastReceipt.current === id) lastReceipt.current = null;
    });
  }, [client, newest]);

  useEffect(() => {
    markRead();
    window.addEventListener("focus", markRead);
    document.addEventListener("visibilitychange", markRead);
    return () => {
      window.removeEventListener("focus", markRead);
      document.removeEventListener("visibilitychange", markRead);
    };
  }, [markRead]);

  function onScroll(e: UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    if (el.scrollHeight + el.scrollTop - el.clientHeight < 400) void loadOlder();
    markRead();
  }

  async function answerInvite(join: boolean) {
    setInviteError(null);
    try {
      if (join) await client.joinRoom(room.roomId);
      else {
        await client.leave(room.roomId);
        onBack();
      }
    } catch (err) {
      setInviteError(`Couldn't ${join ? "join" : "decline"}: ${(err as Error).message ?? "unknown error"}`);
    }
  }

  const encrypted = room.hasEncryptionStateEvent();
  const cryptoOff = encryptionUnavailable(client);
  const invite = room.getMyMembership() === KnownMembership.Invite;
  const joined = room.getMyMembership() === KnownMembership.Join;
  const rawTopic: unknown = room.currentState.getStateEvents(EventType.RoomTopic, "")?.getContent().topic;
  const topic = typeof rawTopic === "string" ? rawTopic : undefined;

  const rows: React.ReactNode[] = [];
  let prev: MatrixEvent | null = null;
  let lastTs: number | null = null;
  for (const event of events) {
    const kind = timelineKind(event);
    if (kind === "hidden") continue;
    const ts = event.getTs();
    if (lastTs === null || !sameDay(lastTs, ts)) {
      rows.push(
        <div key={`day-${ts}`} className="day-divider" role="separator">
          <span>{formatDay(ts)}</span>
        </div>,
      );
      prev = null;
    }
    lastTs = ts;
    if (kind === "state") {
      const line = describeStateSafely(room, event);
      if (line) rows.push(<div key={event.getId()} className="state-line">{line}</div>);
      prev = null;
      continue;
    }
    const continuation =
      !!prev && prev.getSender() === event.getSender() && ts - prev.getTs() < GROUP_WINDOW_MS && !event.isRedacted();
    const key = event.getTxnId() ?? event.getId();
    rows.push(
      <ErrorBoundary key={key} fallback={<div className="state-line">This message couldn't be shown.</div>}>
        <Message room={room} event={event} continuation={continuation} onReply={reply} onQuote={quoteMessage} onEdit={startEdit} />
      </ErrorBoundary>,
    );
    prev = event;
  }

  return (
    <section className="room" aria-label={name}>
      <header className="room-head">
        <button className="icon-btn back-btn" onClick={onBack} aria-label="Back to conversations">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
        <RoomAvatar room={room} size={36} />
        <div className="room-head-text">
          <h1>{name}</h1>
          {topic ? <p title={topic}>{topic}</p> : <p>{room.getJoinedMemberCount()} members</p>}
        </div>
        {encrypted && (
          <span className="pill" title={cryptoOff ?? "Messages here are end-to-end encrypted"}>
            Encrypted
          </span>
        )}
        {joined && (
          <button className="icon-btn" onClick={() => setShowSearch(true)} title="Search" aria-label="Search">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><circle cx="10.5" cy="10.5" r="6" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M15 15l5 5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
          </button>
        )}
        {joined && (
        <button className="icon-btn" onClick={() => setShowPeople(true)} title="People" aria-label="People">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><circle cx="9" cy="8" r="3.2" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M3.5 19c.6-3.2 2.9-5 5.5-5s4.9 1.8 5.5 5M15.5 5.2a3.1 3.1 0 010 5.6M17.5 14.4c1.6.6 2.7 2.1 3 4.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
        </button>
        )}
        {joined && (
          <button className="icon-btn" onClick={() => setShowSettings(true)} data-tip="Room settings" aria-label="Room settings">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M18.43 9.49 L20.99 10.03 L20.99 13.97 L18.43 14.51 L18.32 14.77 L19.75 16.96 L16.96 19.75 L14.77 18.32 L14.51 18.43 L13.97 20.99 L10.03 20.99 L9.49 18.43 L9.23 18.32 L7.04 19.75 L4.25 16.96 L5.68 14.77 L5.57 14.51 L3.01 13.97 L3.01 10.03 L5.57 9.49 L5.68 9.23 L4.25 7.04 L7.04 4.25 L9.23 5.68 L9.49 5.57 L10.03 3.01 L13.97 3.01 L14.51 5.57 L14.77 5.68 L16.96 4.25 L19.75 7.04 L18.32 9.23Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/><circle cx="12" cy="12" r="2.8" fill="none" stroke="currentColor" strokeWidth="1.6"/></svg>
          </button>
        )}
      </header>
      {showSettings && joined && <RoomSettingsPanel room={room} onClose={closeSettings} />}
      {showSearch && joined && <SearchPanel room={room} onClose={closeSearch} />}
      {/* Only members may read the member list (an invite shows stripped state alone). */}
      {showPeople && joined && <MembersPanel room={room} onClose={closePeople} />}

      <div className="timeline-scroller" ref={scroller} onScroll={onScroll}>
        <div className="timeline">
          {loadingOlder && <div className="state-line">Loading earlier messages…</div>}
          {olderFailed && !loadingOlder && (
            <div className="state-line" role="alert">
              Couldn't load earlier messages.{" "}
              <button className="btn-link" onClick={() => void loadOlder(true)}>
                Try again
              </button>
            </div>
          )}
          {!canLoadOlder && <div className="timeline-start">This is the start of {name}.</div>}
          {rows}
        </div>
      </div>

      <div className="typing" aria-live="polite">
        {typing.length === 1 && `${typing[0]} is typing…`}
        {typing.length === 2 && `${typing[0]} and ${typing[1]} are typing…`}
        {typing.length > 2 && "Several people are typing…"}
      </div>

      {invite ? (
        <div className="composer-note">
          You've been invited to this room.{" "}
          <button className="btn btn-primary btn-sm" onClick={() => void answerInvite(true)}>Join</button>{" "}
          <button className="btn btn-sm" onClick={() => void answerInvite(false)}>Decline</button>
          {inviteError && (
            <p className="form-error" role="alert">
              {inviteError}
            </p>
          )}
        </div>
      ) : encrypted && cryptoOff ? (
        // Never send unencrypted into an encrypted room.
        <div className="composer-note">This room is encrypted, and Aether can't send here: {cryptoOff}</div>
      ) : (
        <Composer
          room={room}
          replyTo={replyTo}
          onCancelReply={() => setReplyTo(null)}
          editing={editing}
          onEdit={startEdit}
          onEditLast={editLast}
          quote={quote}
        />
      )}
    </section>
  );
}

/** A state line, or nothing if the event is too malformed to describe. */
function describeStateSafely(room: Room, event: MatrixEvent): string | null {
  try {
    return describeState(room, event);
  } catch {
    return null;
  }
}
