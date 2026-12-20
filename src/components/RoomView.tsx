import { useCallback, useEffect, useRef, useState, type UIEvent } from "react";
import { Direction, EventType, KnownMembership, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient, useTimeline, useTypingMembers } from "../matrix/hooks";
import { describeState, formatDay, sameDay, timelineKind } from "../matrix/events";
import { RoomAvatar } from "./Avatar";
import { Message } from "./Message";
import { Composer } from "./Composer";

const GROUP_WINDOW_MS = 5 * 60_000;

export function RoomView({ room, onBack }: { room: Room; onBack(): void }) {
  const client = useClient();
  const events = useTimeline(client, room);
  const typing = useTypingMembers(client, room);
  const [replyTo, setReplyTo] = useState<MatrixEvent | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);

  const canLoadOlder = room.getLiveTimeline().getPaginationToken(Direction.Backward) !== null;

  const loadOlder = useCallback(async () => {
    if (loadingOlder || !canLoadOlder) return;
    setLoadingOlder(true);
    try {
      await client.scrollback(room, 40);
    } finally {
      setLoadingOlder(false);
    }
  }, [client, room, loadingOlder, canLoadOlder]);

  // Short rooms: keep paginating until the viewport is filled.
  useEffect(() => {
    const el = scroller.current;
    if (el && el.scrollHeight <= el.clientHeight + 40 && canLoadOlder && !loadingOlder) void loadOlder();
  }, [events.length, canLoadOlder, loadingOlder, loadOlder]);

  // Read receipt for the newest real event while the room is open.
  const newest = [...events].reverse().find((e) => e.getId() && !e.getId()!.startsWith("~") && !e.status);
  useEffect(() => {
    if (!newest || newest.getSender() === client.getUserId()) return;
    if (!document.hasFocus()) return;
    client.sendReadReceipt(newest).catch(() => {});
  }, [client, newest]);

  function onScroll(e: UIEvent<HTMLDivElement>) {
    // The scroller is column-reverse, so scrollTop is 0 at the bottom and negative going up.
    const el = e.currentTarget;
    if (el.scrollHeight + el.scrollTop - el.clientHeight < 400) void loadOlder();
  }

  const encrypted = room.hasEncryptionStateEvent();
  const invite = room.getMyMembership() === KnownMembership.Invite;
  const topic = room.currentState.getStateEvents(EventType.RoomTopic, "")?.getContent().topic as string | undefined;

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
      const text = describeState(room, event);
      if (text) rows.push(<div key={event.getId()} className="state-line">{text}</div>);
      prev = null;
      continue;
    }
    const continuation =
      !!prev && prev.getSender() === event.getSender() && ts - prev.getTs() < GROUP_WINDOW_MS && !event.isRedacted();
    rows.push(
      <Message
        key={event.getTxnId() ?? event.getId()}
        room={room}
        event={event}
        continuation={continuation}
        onReply={setReplyTo}
      />,
    );
    prev = event;
  }

  return (
    <section className="room" aria-label={room.name}>
      <header className="room-head">
        <button className="icon-btn back-btn" onClick={onBack} aria-label="Back to conversations">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
        <RoomAvatar room={room} size={36} />
        <div className="room-head-text">
          <h1>{room.name}</h1>
          {topic ? <p title={topic}>{topic}</p> : <p>{room.getJoinedMemberCount()} members</p>}
        </div>
        {encrypted && (
          <span className="pill" title="Aether can't read or send encrypted messages yet">
            Encrypted
          </span>
        )}
      </header>

      <div className="timeline-scroller" ref={scroller} onScroll={onScroll}>
        <div className="timeline">
          {loadingOlder && <div className="state-line">Loading earlier messages…</div>}
          {!canLoadOlder && <div className="timeline-start">This is the start of {room.name}.</div>}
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
          <button className="btn btn-primary btn-sm" onClick={() => client.joinRoom(room.roomId)}>Join</button>
        </div>
      ) : encrypted ? (
        <div className="composer-note">This room is encrypted. Sending encrypted messages isn't supported in Aether yet.</div>
      ) : (
        <Composer room={room} replyTo={replyTo} onCancelReply={() => setReplyTo(null)} />
      )}
    </section>
  );
}
