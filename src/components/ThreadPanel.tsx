import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type UIEvent } from "react";
import { Direction, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useIgnoredUsers } from "../matrix/ignore";
import { useClient } from "../matrix/hooks";
import { canEdit, editableBody, timelineKind } from "../matrix/events";
import { quoteText } from "../matrix/quote";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { newestReply, showingThread, summarize, threadUnread, useThread } from "../matrix/threads";
import { Composer } from "./Composer";
import { ErrorBoundary } from "./ErrorBoundary";
import { ShownMessages } from "./shownMessages";
import { Message } from "./Message";
import { personClicked } from "./personLinks";

const GROUP_WINDOW_MS = 5 * 60_000;

/**
 * A thread, beside the room: its root, the replies, and a composer that
 * replies in the thread. Reading the latest reply here marks the thread read.
 */
/** Rows in the panel are found by this prefix, apart from the same messages in the room. */
export const THREAD_ANCHOR = "thread-evt-";
/** How many pages of earlier replies to load looking for a reply to show. */
const MAX_FOCUS_PAGES = 10;

export function ThreadPanel({
  room,
  threadId,
  focus,
  onClose,
  onOpenPerson,
  mention,
}: {
  room: Room;
  threadId: string;
  /** A reply to show and highlight; each request (n) once. */
  focus?: { eventId: string; n: number } | null;
  onClose(): void;
  onOpenPerson?(userId: string): void;
  /** A person to mention in this thread's composer; a new object each time. */
  mention?: { userId: string; name: string } | null;
}) {
  const client = useClient();
  const ignored = useIgnoredUsers(client);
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
  // Looking for a reply asked for (from a link, say): until it's shown, or
  // the search gives up, the panel isn't at its latest replies, whatever
  // the scroll position says: it doesn't follow new ones, mark them read, or
  // keep their notifications away.
  const seeking = useRef(!!focus);
  const atLatest = useCallback(() => atBottom.current && !seeking.current, []);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && atLatest()) el.scrollTop = el.scrollHeight;
  }, [events.length, threadId, root]);

  // While open, its new replies don't notify when it's at the latest.
  useEffect(() => showingThread(room.roomId, threadId, atLatest), [room, threadId, atLatest]);

  // Show the reply asked for: once it's loaded, or after loading earlier
  // replies until it is (a page at a time, up to a limit for each request).
  const search = useRef<{ n: number; pages: number; done: boolean } | null>(null);
  // The thread exists and the SDK has fetched its first replies.
  const ready = !!thread && thread.initialEventsFetched;
  const highlight = useRef<{ el: Element; timer: number } | null>(null);
  const flash = useCallback((el: Element) => {
    if (highlight.current) {
      window.clearTimeout(highlight.current.timer);
      highlight.current.el.classList.remove("jump-target");
    }
    el.classList.add("jump-target");
    const timer = window.setTimeout(() => {
      el.classList.remove("jump-target");
      if (highlight.current?.el === el) highlight.current = null;
    }, 2500);
    highlight.current = { el, timer };
  }, []);
  useEffect(
    () => () => {
      if (highlight.current) window.clearTimeout(highlight.current.timer);
    },
    [],
  );
  useEffect(() => {
    if (!focus) return;
    if (search.current?.n !== focus.n) {
      search.current = { n: focus.n, pages: 0, done: false };
      seeking.current = true;
    }
    const s = search.current;
    if (s.done) return;
    const el = document.getElementById(`${THREAD_ANCHOR}${focus.eventId}`);
    if (el) {
      s.done = true;
      seeking.current = false;
      atBottom.current = false;
      el.scrollIntoView({ block: "center" });
      flash(el);
      return;
    }
    // Not loaded yet (no thread, or its first replies still on their way):
    // keep looking once they're in.
    if (!ready || loadingOlder) return;
    if (canLoadOlder && !olderFailed && s.pages < MAX_FOCUS_PAGES) {
      s.pages++;
      void loadOlder();
      return;
    }
    // Not found: stop looking, and be an ordinary panel again.
    s.done = true;
    seeking.current = false;
    // loadOlder is recreated each render; what matters is listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focus?.n, events.length, ready, canLoadOlder, loadingOlder, olderFailed, flash]);

  // A receipt for the newest reply once it's been seen: the window visible
  // and focused, and the thread scrolled to the bottom. Its thread_id is the
  // thread's (the SDK takes it from the event), so the room's own timeline
  // is untouched. The root belongs to the room's timeline, so it never counts.
  const newest = newestReply(events, threadId);
  const lastReceipt = useRef<string | null>(null);
  const markRead = useCallback(() => {
    if (!newest || newest.getSender() === client.getUserId()) return;
    if (document.visibilityState !== "visible" || !document.hasFocus() || !atLatest()) return;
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
    // Escape in something open over the thread (an image, say) is that one's.
    if ((e.target as Element).closest('[role="dialog"], [role="menu"]')) return;
    if (e.key === "Escape" && !e.defaultPrevented) {
      e.preventDefault();
      onClose();
    }
  }

  const rows: React.ReactNode[] = [];
  const shown: MatrixEvent[] = root && !ignored.has(root.getSender() ?? "") ? [root] : [];
  let prev: MatrixEvent | null = null;
  for (const event of events) {
    const kind = timelineKind(event);
    if (kind === "hidden" || kind === "state") continue;
    if (ignored.has(event.getSender() ?? "")) continue;
    const continuation = !!prev && prev.getSender() === event.getSender() && event.getTs() - prev.getTs() < GROUP_WINDOW_MS && !event.isRedacted();
    shown.push(event);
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
      <ShownMessages.Provider value={shown}>
      <div className="thread-scroller" ref={scroller} onScroll={onScroll}>
        <div
          className="timeline thread-timeline"
          onClick={(e) => {
            // A mention opens the person's details.
            const id = onOpenPerson && personClicked(e);
            if (id) {
              e.preventDefault();
              onOpenPerson(id);
            }
          }}
        >
          {root && ignored.has(root.getSender() ?? "") ? (
            <div className="state-line">A message from someone you've ignored.</div>
          ) : root ? (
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
      </ShownMessages.Provider>
      <Composer
        room={room}
        threadId={threadId}
        replyTo={replyTo}
        onCancelReply={() => setReplyTo(null)}
        editing={editing}
        onEdit={startEdit}
        onEditLast={editLast}
        quote={quote}
        mention={mention}
      />
    </aside>
  );
}
