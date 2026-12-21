import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type UIEvent } from "react";
import { Direction, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { canEdit, editableBody, timelineKind } from "../matrix/events";
import { quoteText } from "../matrix/quote";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { newestReply, summarize, threadUnread, useThread } from "../matrix/threads";
import { Composer } from "./Composer";
import { ErrorBoundary } from "./ErrorBoundary";
import { Message } from "./Message";

const GROUP_WINDOW_MS = 5 * 60_000;

/**
 * A thread, beside the room: its root, the replies, and a composer that
 * replies in the thread. Reading the latest reply here marks the thread read.
 */
/** Rows in the panel are found by this prefix, apart from the same messages in the room. */
export const THREAD_ANCHOR = "thread-evt-";

export function ThreadPanel({
  room,
  threadId,
  onClose,
  onOpenPerson,
}: {
  room: Room;
  threadId: string;
  onClose(): void;
  onOpenPerson?(userId: string): void;
}) {
  const client = useClient();
  useRoomNames();
  const { thread, events } = useThread(client, room, threadId);
  const root = thread?.rootEvent ?? room.findEventById(threadId) ?? null;
  const panel = useRef<HTMLElement>(null);
  const scroller = useRef<HTMLDivElement>(null);

  const [replyTo, setReplyTo] = useState<MatrixEvent | null>(null);
  const [editing, setEditing] = useState<MatrixEvent | null>(null);
  const [quote, setQuote] = useState<{ text: string } | null>(null);
  const reply = useCallback((e: MatrixEvent) => {
    setEditing(null);
    setReplyTo(e);
  }, []);
  const startEdit = useCallback((e: MatrixEvent | null) => {
    if (e) setReplyTo(null);
    setEditing(e);
  }, []);
  const quoteMessage = useCallback((e: MatrixEvent) => setQuote({ text: quoteText(editableBody(e)) }), []);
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

  // A different thread: start afresh.
  useEffect(() => {
    setReplyTo(null);
    setEditing(null);
    panel.current?.focus();
  }, [threadId]);

  // Earlier replies, page by page (the SDK fetches the latest when the thread is first seen).
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [olderFailed, setOlderFailed] = useState(false);
  const canLoadOlder = !!thread && !!thread.liveTimeline.getPaginationToken(Direction.Backward);
  async function loadOlder() {
    if (!thread || loadingOlder) return;
    setLoadingOlder(true);
    setOlderFailed(false);
    try {
      await client.paginateEventTimeline(thread.liveTimeline, { backwards: true, limit: 30 });
    } catch {
      setOlderFailed(true);
    } finally {
      setLoadingOlder(false);
    }
  }

  // Follow the newest reply while at the bottom (and on opening).
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [events.length, threadId, root]);

  // A receipt for the newest reply once it's been seen: the window visible
  // and focused, and the thread scrolled to the bottom. Its thread_id is the
  // thread's (the SDK takes it from the event), so the room's own timeline
  // is untouched. The root belongs to the room's timeline, so it never counts.
  const newest = newestReply(events, threadId);
  const lastReceipt = useRef<string | null>(null);
  const markRead = useCallback(() => {
    if (!newest || newest.getSender() === client.getUserId()) return;
    if (document.visibilityState !== "visible" || !document.hasFocus() || !atBottom.current) return;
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
    atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    markRead();
  }

  function onKeyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.key === "Escape" && !e.defaultPrevented) {
      e.preventDefault();
      onClose();
    }
  }

  const rows: React.ReactNode[] = [];
  let prev: MatrixEvent | null = null;
  for (const event of events) {
    const kind = timelineKind(event);
    if (kind === "hidden" || kind === "state") continue;
    const continuation = !!prev && prev.getSender() === event.getSender() && event.getTs() - prev.getTs() < GROUP_WINDOW_MS && !event.isRedacted();
    rows.push(
      <ErrorBoundary key={event.getTxnId() ?? event.getId()} fallback={<div className="state-line">This message couldn't be shown.</div>}>
        <Message anchorPrefix={THREAD_ANCHOR} room={room} event={event} continuation={continuation} onReply={reply} onQuote={quoteMessage} onEdit={startEdit} onOpenPerson={onOpenPerson} />
      </ErrorBoundary>,
    );
    prev = event;
  }
  const replies = thread ? summarize(thread).replies : 0;
  const unread = threadUnread(room, threadId);

  return (
    <aside className="thread-panel" ref={panel} tabIndex={-1} aria-label="Thread" onKeyDown={onKeyDown}>
      <header className="thread-head">
        <div>
          <h2>Thread</h2>
          <p className="muted">{roomDisplayName(client, room)}</p>
        </div>
        <button className="icon-btn" onClick={onClose} aria-label="Close thread">
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
        </button>
      </header>
      <div className="thread-scroller" ref={scroller} onScroll={onScroll}>
        <div className="timeline thread-timeline">
          {root ? (
            <ErrorBoundary fallback={<div className="state-line">This message couldn't be shown.</div>}>
              <Message anchorPrefix={THREAD_ANCHOR} room={room} event={root} continuation={false} onReply={reply} onQuote={quoteMessage} onEdit={startEdit} onOpenPerson={onOpenPerson} />
            </ErrorBoundary>
          ) : (
            <div className="state-line">Loading the thread…</div>
          )}
          <div className="thread-divider" role="separator">
            <span>
              {replies ? `${replies} ${replies === 1 ? "reply" : "replies"}` : "No replies yet"}
              {unread && <span className="visually-hidden">, unread</span>}
            </span>
          </div>
          {canLoadOlder && (
            <div className="state-line">
              {loadingOlder ? (
                "Loading earlier replies…"
              ) : (
                <button className="btn-link" onClick={() => void loadOlder()}>
                  {olderFailed ? "Couldn't load earlier replies. Try again" : "Show earlier replies"}
                </button>
              )}
            </div>
          )}
          {rows}
        </div>
      </div>
      <Composer
        room={room}
        threadId={threadId}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        editing={editing}
        onEdit={startEdit}
        onEditLast={editLast}
        quote={quote}
      />
    </aside>
  );
}
