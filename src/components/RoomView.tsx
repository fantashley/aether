import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type UIEvent } from "react";
import { flushSync } from "react-dom";
import { ContextMenu } from "./ContextMenu";
import { placeReceipts, useReceiptsVersion } from "../matrix/receipts";
import { eventAt, landingIndex } from "../matrix/jump";
import { followTouch } from "./touchScroll";
import { WHEEL_MS, above, isWheelJump } from "./wheelJump";
import { PinsContext, setPinned, usePins } from "../matrix/pins";
import { CallBar } from "./CallBar";
import { useCalls, useCanCall } from "./CallWindow";
import { useCall } from "../matrix/calls";
import { PinnedBar } from "./PinnedBar";
import { useIgnoredUsers } from "../matrix/ignore";
import { JumpDateDialog, JumpMenu } from "./JumpToDate";
import { quoteText } from "../matrix/quote";
import { roomDisplayName, useRoomNames } from "../matrix/roomName";
import { Direction, EventType, KnownMembership, RoomEvent, type EventTimelineSet, type IRoomTimelineData, type MatrixEvent, type Room } from "matrix-js-sdk";
import { liveView, newView, pageView, type TimelineView } from "../matrix/timelineView";
import { useClient, useTimeline, useTypingMembers } from "../matrix/hooks";
import { isCallNotice } from "../matrix/calls";
import { canEdit, editableBody, describeState, formatDay, sameDay, timelineKind } from "../matrix/events";
import { RoomAvatar } from "./Avatar";
import { Message } from "./Message";
import { Composer } from "./Composer";
import { MembersPanel } from "./MembersPanel";
import { personClicked } from "./personLinks";
import { PersonPanel } from "./PersonPanel";
import { RoomSettingsPanel } from "./RoomSettingsPanel";
import { SearchPanel } from "./SearchPanel";
import { joinedRoomFor, useNavigate } from "./navigate";
import { parseMatrixLink } from "../matrix/rooms";
import { enterRoom, useSuccession, type Predecessor, type Successor } from "../matrix/upgrades";
import { encryptionUnavailable } from "../matrix/crypto";
import { ErrorBoundary } from "./ErrorBoundary";
import { ShownMessages } from "./shownMessages";
import { ThreadPanel } from "./ThreadPanel";
import { useFresh } from "../matrix/freshness";
import { isMarkedUnread, setMarkedUnread } from "../matrix/roomActions";
import { useUnreadLine } from "../matrix/unreadLine";
import { mainTimelineAt, placeOf, threadIdOf, threadsOn, useRoomThreads } from "../matrix/threads";

const GROUP_WINDOW_MS = 5 * 60_000;

/** Whether older messages should load by now: ahead of getting there, so a quick scroll seldom has to wait. */
function nearTop(el: HTMLElement): boolean {
  // column-reverse: scrollTop is 0 at the bottom and negative going up.
  return el.scrollHeight + el.scrollTop - el.clientHeight < Math.max(400, el.clientHeight * 2.5);
}

export function RoomView({
  room,
  onBack,
  target,
  onTargetTaken,
}: {
  room: Room;
  onBack(): void;
  /** A message to jump to (from a link); `n` tells one request from the next. */
  target?: { eventId: string; n: number } | null;
  /** Called once the jump to `target` has started, so it's never replayed. */
  onTargetTaken?(): void;
}) {
  const client = useClient();
  const ignored = useIgnoredUsers(client);
  const pins = usePins(client, room);
  const { successor, predecessor } = useSuccession(client, room);
  const pinsHere = useMemo(() => ({ ...pins, set: (eventId: string, on: boolean) => setPinned(client, room, eventId, on) }), [pins, client, room]);
  useRoomNames();
  const name = roomDisplayName(client, room);
  // The timeline is read through a view (see timelineView.ts): at the live
  // end normally, or around the message a jump found. Scrolling moves it
  // along linked stretches of history either way; paging up to the live end
  // is simply the present again. Each jump loads a view of its own, shown
  // once ready; a view is disposed once replaced.
  // Made in an effect, not while rendering, so a render React throws away
  // leaves no window behind (until then, the live timeline is read as is).
  const [view, setView] = useState<TimelineView | null>(null);
  // Each jump (and each return to the latest) supersedes any still loading.
  const jumpGen = useRef(0);
  // The view on screen, for loads that finish after it's been replaced.
  const shownView = useRef(view);
  shownView.current = view;
  useLayoutEffect(() => {
    if (view) return;
    const v = liveView(client, room);
    setView(v);
    // Undone (React running effects twice) before it was ever shown.
    return () => {
      if (shownView.current !== v) v.dispose();
    };
  }, [client, room, view]);
  useEffect(() => () => view?.dispose(), [view]);
  // Once unmounted, any jump still loading is dropped (and its view disposed).
  useEffect(
    () => () => {
      jumpGen.current++;
    },
    [],
  );
  const [version, bump] = useReducer((n: number) => n + 1, 0);
  const loaded = useTimeline(client, room, view, version);
  // Older messages that have come in while a finger scrolls: not shown until
  // it has come to rest (see touchScroll.ts). `from` is the first one shown;
  // with nothing shown yet, only what has newly arrived (`arrived`) is.
  const holding = useRef<{ view: TimelineView; from: MatrixEvent | undefined; arrived: Set<MatrixEvent> } | null>(null);
  const held = holding.current?.view === view ? holding.current : null;
  const events = useMemo(() => {
    if (held && !held.from) return loaded.filter((e) => held.arrived.has(e));
    const at = held?.from ? loaded.indexOf(held.from) : 0;
    return at > 0 ? loaded.slice(at) : loaded;
  }, [loaded, held]);
  // At the present: following the live end.
  const atPresent = view?.following ?? true;
  // The event a jump found; it lands on the first message from there.
  const [landing, setLanding] = useState<string | null>(null);
  const [jumpMenu, setJumpMenu] = useState<{ x: number; y: number; from: HTMLElement } | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number; from: HTMLElement } | null>(null);
  const [pickingDate, setPickingDate] = useState(false);
  // Opened at a message: jumping from the first render, so nothing is
  // marked read in the live view shown while it loads.
  const [jumping, setJumping] = useState(!!target);
  // Scrolled more than a screen up from the bottom (#130), and the last
  // event there was when you left the bottom: messages from others after it
  // are new to you.
  const [away, setAway] = useState(false);
  const [leftAt, setLeftAt] = useState<string | null>(null);
  const [jumpError, setJumpError] = useState<string | null>(null);
  // Counts as unread, for the line above what is: a message shown, from someone else.
  const isNews = useCallback(
    (e: MatrixEvent) => timelineKind(e) === "message" && e.getSender() !== client.getUserId() && !ignored.has(e.getSender() ?? ""),
    [client, ignored],
  );
  const { lineId: unreadFrom, onSent: receiptSent } = useUnreadLine(client, room, events, isNews);
  // Opened: no longer marked as unread. Not before the app has caught up:
  // nothing can be changed until then, and the mark may only come in then.
  const fresh = useFresh(client, room.roomId);
  const cleared = useRef(false);
  useEffect(() => {
    if (!fresh || cleared.current) return;
    cleared.current = true;
    if (isMarkedUnread(room)) setMarkedUnread(client, room, false).catch(() => {});
  }, [client, room, fresh]);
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
  // A person's details: from a message, or from the People list (Back returns there).
  // From a thread, Mention goes to the thread's composer.
  const [person, setPerson] = useState<{ id: string; fromList: boolean; inThread?: boolean } | null>(null);
  const openPerson = useCallback((id: string) => setPerson({ id, fromList: false }), []);
  const openPersonInThread = useCallback((id: string) => setPerson({ id, fromList: false, inThread: true }), []);
  // A person to mention in a composer, from their details: the room's, or
  // (with `thread`) that thread's. A request is used once: the composer
  // takes it as it renders, then it's cleared, so no composer mounted
  // later (another thread, the same one reopened) takes it again.
  const [mention, setMention] = useState<{ userId: string; name: string; thread: string | null } | null>(null);
  useEffect(() => {
    if (mention) setMention(null);
  }, [mention]);
  const closePerson = useCallback(() => {
    setPerson(null);
    setShowPeople(false);
  }, []);
  const backToPeople = useCallback(() => setPerson(null), []);
  /** What opened the room's settings, while they're open. */
  const [callMenu, setCallMenu] = useState<{ x: number; y: number; from: HTMLElement } | null>(null);
  const [settingsFrom, setSettingsFrom] = useState<HTMLElement | null>(null);
  const closeSettings = useCallback(() => setSettingsFrom(null), []);
  const [showSearch, setShowSearch] = useState(false);
  const closeSearch = useCallback(() => setShowSearch(false), []);
  // The thread open beside the room (its root's id), if any.
  const [threadId, setThreadId] = useState<string | null>(null);
  // A reply in it to show (from a link, a search hit or a notification).
  const [threadFocus, setThreadFocus] = useState<{ eventId: string; n: number } | null>(null);
  const closeThread = useCallback(() => setThreadId(null), []);
  const openThread = useCallback((rootId: string) => {
    setThreadFocus(null);
    setThreadId(rootId);
  }, []);
  // The lines under thread roots follow their threads.
  useRoomThreads(room);
  const threads = threadsOn(client);
  const scroller = useRef<HTMLDivElement>(null);

  const touching = useRef<ReturnType<typeof followTouch> | null>(null);
  useEffect(() => {
    const t = (touching.current = followTouch(scroller.current!));
    return () => t.stop();
  }, []);

  // One page at a time, either way: with a full window, each drops what the other adds.
  // Per view, so one that's been replaced holds nothing up.
  const paging = useRef(new WeakSet<TimelineView>());
  /** A scroll asked for older messages while another page was on its way. */
  const olderDue = useRef(false);
  /**
   * The first events of this view that older ones have been loaded from since someone last used
   * the wheel, a finger, a pointer or a key. Not loaded from again until then: a full window drops
   * its newest events for them, and those load back. (Not until a scroll: keeping the place, or
   * content getting shorter, scrolls too.)
   */
  const paged = useMemo(() => ({ from: new WeakSet<MatrixEvent>() }), [view]);
  useEffect(() => {
    // On the window: keys scroll the timeline without being pressed in it.
    const used = () => void (paged.from = new WeakSet());
    const types = ["wheel", "touchstart", "pointerdown", "keydown"];
    for (const t of types) window.addEventListener(t, used, { capture: true, passive: true });
    return () => {
      for (const t of types) window.removeEventListener(t, used, { capture: true });
    };
  }, [paged]);

  const canLoadOlder = !!view && (!!held || view.window.canPaginate(Direction.Backward));

  const loadOlder = useCallback(
    async (why?: "scrolled" | "retry") => {
      if (!view || loadingOlder || !canLoadOlder || (olderFailed && why !== "retry")) return;
      const v = view;
      const from: MatrixEvent | undefined = v.window.getEvents()[0];
      if (from && why !== "retry" && paged.from.has(from)) return;
      if (paging.current.has(v)) {
        if (why === "scrolled") olderDue.current = true;
        return;
      }
      olderDue.current = false;
      paging.current.add(v);
      setOlderFailed(false);
      setLoadingOlder(true);
      const hold = (holding.current = { view: v, from, arrived: new Set<MatrixEvent>() });
      // Only what's new: history loading for a view just left comes in this way too.
      const note = (e: MatrixEvent, r: Room | undefined, _toStart: boolean | undefined, _removed: boolean, data: IRoomTimelineData) => {
        if (data.liveEvent && r?.roomId === room.roomId) hold.arrived.add(e);
      };
      client.on(RoomEvent.Timeline, note);
      const failed = await pageView(room, v, Direction.Backward).then(
        (r) => r === "stalled",
        () => true,
      );
      if (from && !failed) paged.from.add(from);
      await touching.current?.atRest();
      client.off(RoomEvent.Timeline, note);
      if (holding.current === hold) holding.current = null;
      paging.current.delete(v);
      // On the page at once, before a finger can touch it again.
      flushSync(() => {
        setLoadingOlder(false);
        if (v !== shownView.current) return;
        if (failed) setOlderFailed(true);
        bump();
      });
    },
    [client, room, view, paged, loadingOlder, canLoadOlder, olderFailed],
  );

  // Away from the present, newer messages load as you near the bottom.
  const [loadingNewer, setLoadingNewer] = useState(false);
  const [newerFailed, setNewerFailed] = useState(false);
  const loadNewer = useCallback(
    async (retry = false) => {
      if (!view || atPresent || loadingNewer || (newerFailed && !retry) || paging.current.has(view)) return;
      const v = view;
      paging.current.add(v);
      setNewerFailed(false);
      setLoadingNewer(true);
      try {
        const r = await pageView(room, v, Direction.Forward);
        if (v !== shownView.current) return;
        if (r === "caught-up") {
          // Read up to date, with the live end past a gap: carry on from
          // the live timeline (what's on screen stays put if it's there).
          setView(liveView(client, room));
          return;
        }
        // Stalled: stop loading by itself until the person asks again.
        if (r === "stalled") setNewerFailed(true);
        bump();
      } catch {
        if (v === shownView.current) setNewerFailed(true);
      } finally {
        paging.current.delete(v);
        setLoadingNewer(false);
        // Even if nothing on screen changed: older ones may be waiting their turn.
        bump();
      }
    },
    [client, room, view, atPresent, loadingNewer, newerFailed],
  );

  // What's on screen stays put as rows come and go (pages loading below,
  // new messages, decryption, edits): the lowest row in view is noted after
  // each change and each scroll, and put back where it was after the next
  // render. Only at the bottom of the present does the view follow the
  // bottom instead, as new messages arrive; in history it stays on what's
  // shown even at the bottom, so a page loading below doesn't skip past.
  const anchor = useRef<{ id: string; top: number; above: number } | null>(null);
  // Whether the view was at the bottom of the present when last noted. By the time a new row has
  // rendered, the browser may already have moved the view up by its height.
  const atEnd = useRef(true);
  const noteAnchor = useCallback(() => {
    const el = scroller.current;
    anchor.current = null;
    if (!el) return;
    const up = Math.abs(el.scrollTop);
    const present = shownView.current?.following ?? true;
    // Chrome and Firefox keep a place of their own unless the scroller is at
    // the bottom to the pixel. A rounding error above it (a scaled screen),
    // that would let the last rows grow out of sight below (#235).
    // Any further, someone may be starting to scroll: theirs is kept.
    el.style.setProperty("overflow-anchor", present && up <= 2 ? "none" : "auto");
    atEnd.current = present && up <= 80;
    if (atEnd.current) return;
    // Measured from the scroller's own top, so a move of the whole room
    // (its opening animation) doesn't count as the row moving.
    const box = el.getBoundingClientRect();
    const rows = el.querySelectorAll<HTMLElement>(".timeline > [id]");
    for (let i = rows.length - 1; i >= 0; i--) {
      const top = rows[i].getBoundingClientRect().top - box.top;
      if (top < box.height) {
        anchor.current = { id: rows[i].id, top, above: above(el, rows[i]) };
        return;
      }
    }
  }, []);
  // Older messages just added above what's in view: how tall they are, and
  // where the view was then. Only for a scroll
  // event in the next two frames (see settleScroll).
  const grown = useRef<{ by: number; at: number } | null>(null);
  /** When the wheel was last turned, with no press or key since (which may scroll too). */
  const wheeled = useRef(-Infinity);
  const notWheeling = () => {
    wheeled.current = -Infinity;
  };
  /**
   * Chrome keeps a wheel scroll under way by its distance from the top. If
   * older messages go in there in the same frame, the view jumps up by their
   * height (#227). Put back in the scroll event, that isn't drawn. Any other
   * scroll (dragging the scrollbar, a jump, a smaller move) is left alone.
   */
  const settleScroll = useCallback((el: HTMLElement) => {
    const g = grown.current;
    grown.current = null;
    if (!g || performance.now() - wheeled.current > WHEEL_MS) return;
    if (isWheelJump(el.scrollTop - g.at, g.by)) el.scrollTop += g.by;
  }, []);
  // The newest event with a row on screen (set as the rows are made, below), and every event there was before this render.
  const newestShown = useRef<MatrixEvent | null>(null);
  const eventsBefore = useRef<ReadonlySet<MatrixEvent>>(new Set());
  useLayoutEffect(() => {
    const el = scroller.current;
    const a = anchor.current;
    // A new row while following the bottom: all of it comes into view.
    // Only then, so a reaction, an edit or the last row going away doesn't pull back a scroll up.
    const last = newestShown.current;
    if (el && !a && atEnd.current && last && !eventsBefore.current.has(last) && (shownView.current?.following ?? true)) el.scrollTop = 0;
    eventsBefore.current = new Set(events);
    const node = a && document.getElementById(a.id);
    if (el && a && node) el.scrollTop += node.getBoundingClientRect().top - el.getBoundingClientRect().top - a.top;
    // The same row in the same view (a jump forgets it): what's new above it.
    const by = el && a && node ? above(el, node) - a.above : 0;
    const g = (grown.current = el && by > 0 ? { by, at: el.scrollTop } : null);
    // Scroll events come before these in a frame, so this is after the second frame's.
    if (g) requestAnimationFrame(() => requestAnimationFrame(() => grown.current === g && (grown.current = null)));
    noteAnchor();
    // (The unread line takes up room too, and can move by itself.)
  }, [events, unreadFrom, noteAnchor]);

  /**
   * Jump to the event `find` gives (null: the latest), loading the history
   * around it. `failure` is shown if it can't be found or loaded.
   */
  const jump = useCallback(
    async (find: () => Promise<string | null>, failure: string, found?: () => void) => {
      const gen = ++jumpGen.current;
      setJumpMenu(null);
      setPickingDate(false);
      setJumpError(null);
      setJumping(true);
      try {
        const id = await find();
        if (gen !== jumpGen.current) return;
        // Still the jump wanted: what it found can take effect.
        found?.();
        // A view of its own, so a slower earlier jump never touches the one shown.
        const v = id ? newView(client, room) : liveView(client, room);
        try {
          if (id) await v.window.load(id, 60);
        } catch (err) {
          v.dispose();
          throw err;
        }
        if (gen !== jumpGen.current) {
          v.dispose();
          return;
        }
        v.following = v.following || !v.window.canPaginate(Direction.Forward);
        anchor.current = null;
        setOlderFailed(false);
        setNewerFailed(false);
        setView(v);
        if (id) setLanding(id);
        // Nothing since then: the latest messages are the closest.
        else requestAnimationFrame(() => scroller.current?.scrollTo({ top: 0 }));
      } catch {
        if (gen === jumpGen.current) setJumpError(failure);
      } finally {
        if (gen === jumpGen.current) setJumping(false);
      }
    },
    [client, room],
  );
  const jumpTo = useCallback(
    (ts: number) => jump(() => mainTimelineAt(client, room, ts, (t) => eventAt(client, room, t)), "Couldn't jump to that date."),
    [client, room, jump],
  );
  // To a message: loading its context fails if it isn't in this room or
  // can't be seen.
  // A reply in a thread opens its thread, showing the reply, with the room
  // at the thread's root: the room's timeline doesn't hold thread replies.
  // Search hits, links and notifications all come here.
  // The lookup is part of the jump, so a newer jump (or leaving) drops it.
  const jumpToEvent = useCallback(
    (eventId: string) => {
      let threadOf: string | null = null;
      return jump(
        async () => {
          if (!threadsOn(client)) return eventId;
          threadOf = (await placeOf(client, room, eventId))?.threadId ?? null;
          return threadOf ?? eventId;
        },
        "Couldn't find that message.",
        () => {
          if (!threadOf) return;
          setThreadId(threadOf);
          setThreadFocus({ eventId, n: Date.now() });
        },
      );
    },
    [client, room, jump],
  );
  useEffect(() => {
    if (!target) return;
    void jumpToEvent(target.eventId);
    onTargetTaken?.();
    // Each request once (n), not again when the callback changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target?.n]);

  // Links to rooms we're in, or to messages in them, open here rather than
  // at matrix.to.
  const navigate = useNavigate();
  const followLink = useCallback(
    (e: React.MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      // A mention opens the person's details.
      const mentioned = personClicked(e);
      if (mentioned) {
        e.preventDefault();
        openPerson(mentioned);
        return;
      }
      const a = (e.target as Element).closest?.("a[href]");
      const link = a && parseMatrixLink(a.getAttribute("href")!);
      const to = link && joinedRoomFor(client, link.idOrAlias);
      if (!link || !to) return;
      e.preventDefault();
      if (to.roomId === room.roomId && link.eventId) void jumpToEvent(link.eventId);
      else navigate({ roomId: to.roomId, eventId: link.eventId });
    },
    [client, room, navigate, jumpToEvent, openPerson],
  );

  const jumpToLatest = useCallback(() => {
    jumpGen.current++;
    setJumping(false);
    setLanding(null);
    setOlderFailed(false);
    setNewerFailed(false);
    anchor.current = null;
    setView(liveView(client, room));
    requestAnimationFrame(() => scroller.current?.scrollTo({ top: 0, behavior: "smooth" }));
  }, [client, room]);

  // A gap in the live timeline (the SDK starts a new one): a view that was
  // following the live end moves to the new one. (The old timeline now has
  // a forward token, so whether it was following is what's remembered.)
  useEffect(() => {
    const onReset = (r: Room | undefined, set?: EventTimelineSet) => {
      // Only the room's own timeline: a thread's resets are its own business.
      if (set && set !== room.getUnfilteredTimelineSet()) return;
      if (r?.roomId === room.roomId && shownView.current?.following) setView(liveView(client, room));
    };
    client.on(RoomEvent.TimelineReset, onReset);
    return () => {
      client.off(RoomEvent.TimelineReset, onReset);
    };
  }, [client, room]);

  // Sending a message brings you to the bottom, where it shows: from
  // history, back to the latest; at the latest but scrolled up, down to it.
  // Once per message (its echo is updated as it's sent), and only for a new
  // message: not an edit, a reaction or a deletion of an older one.
  // Kept across views, so a message's later updates never count again,
  // after the jump back from history or on going into history meanwhile.
  const sentSeen = useRef(new WeakSet<MatrixEvent>());
  useEffect(() => {
    const seen = sentSeen.current;
    const onEcho = (event: MatrixEvent, r: Room) => {
      if (r.roomId !== room.roomId || event.getSender() !== client.getUserId()) return;
      // Not a reply sent in a thread: that shows in the thread, not here.
      if (threadIdOf(event) || timelineKind(event) !== "message" || seen.has(event)) return;
      seen.add(event);
      if (!atPresent) return jumpToLatest();
      // At once, not smoothly: the place-keeper (anchor, above) would put
      // a smooth scroll back as the message's next update re-renders. At
      // the bottom it keeps no place, and the view follows the message.
      const el = scroller.current;
      if (el) el.scrollTop = 0;
      noteAnchor();
    };
    client.on(RoomEvent.LocalEchoUpdated, onEcho);
    return () => {
      client.off(RoomEvent.LocalEchoUpdated, onEcho);
    };
  }, [client, room, atPresent, jumpToLatest, noteAnchor]);

  // Away from the present, keep loading while the bottom is in reach (a
  // short stretch, a tall window), until the present or a stall.
  useEffect(() => {
    const el = scroller.current;
    if (atPresent || !el || landing) return;
    if (Math.abs(el.scrollTop) < 400) void loadNewer();
  }, [events, atPresent, landing, loadNewer, loadingOlder]);

  // Short rooms: keep paginating until the viewport is filled. And once
  // scrolled up (past where newer ones load, in history), until there's enough above.
  useEffect(() => {
    const el = scroller.current;
    if (el && (el.scrollHeight <= el.clientHeight + 40 || ((olderDue.current || Math.abs(el.scrollTop) >= 400) && nearTop(el)))) void loadOlder();
  }, [events.length, version, loadOlder, loadingNewer]);

  // Read receipt for the newest real event, but only once it has actually
  // been seen: window visible and focused, and the timeline scrolled to the bottom.
  // Not while a jump loads: the view on screen is about to be replaced.
  const newest = !atPresent || jumping ? undefined : [...events].reverse().find((e) => e.getId() && !e.getId()!.startsWith("~") && !e.status);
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
    receiptSent(id);
    client.sendReadReceipt(newest).catch(() => {
      if (lastReceipt.current === id) lastReceipt.current = null;
    });
  }, [client, newest, receiptSent]);

  useEffect(() => {
    markRead();
    window.addEventListener("focus", markRead);
    document.addEventListener("visibilitychange", markRead);
    return () => {
      window.removeEventListener("focus", markRead);
      document.removeEventListener("visibilitychange", markRead);
    };
  }, [markRead]);

  // Coming back to the live timeline from history above the bottom (paging
  // forward), what's there now isn't news: count from here.
  const eventsNow = useRef(events);
  eventsNow.current = events;
  useEffect(() => {
    const el = scroller.current;
    setLeftAt(atPresent && el && Math.abs(el.scrollTop) > 80 ? lastDelivered(eventsNow.current) : null);
  }, [atPresent]);
  const unseen = useMemo(() => {
    if (!leftAt || !atPresent) return 0;
    const at = events.findIndex((e) => e.getId() === leftAt);
    if (at < 0) return 0;
    const me = client.getUserId();
    return events.slice(at + 1).filter((e) => timelineKind(e) === "message" && e.getSender() !== me && !e.status).length;
  }, [client, events, leftAt, atPresent]);

  const jumpToBottom = useCallback(() => {
    if (!atPresent) return jumpToLatest();
    scroller.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, [atPresent, jumpToLatest]);

  function onScroll(e: UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    settleScroll(el);
    // column-reverse: scrollTop is 0 at the bottom and negative going up.
    const up = Math.abs(el.scrollTop);
    setAway(up > el.clientHeight);
    // Back at the bottom (as for read receipts), what's new has been seen.
    // Only the live timeline has news: history (after a jump) records nothing.
    if (up <= 80 || !atPresent) setLeftAt(null);
    else setLeftAt((at) => at ?? lastDelivered(events));
    if (!atPresent && Math.abs(el.scrollTop) < 400) void loadNewer();
    if (nearTop(el)) void loadOlder("scrolled");
    noteAnchor();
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
  const calls = useCalls();
  const canCall = !!useCanCall(room) && joined && calls?.roomId !== room.roomId;
  // Where a call is going on already, this joins it.
  const ongoing = useCall(client, room).length > 0;
  const callItems = canCall
    ? (["voice", "video"] as const).map((kind) => ({ label: kind === "voice" ? "Voice call" : "Video call", onSelect: () => calls?.open(room, kind, ongoing) }))
    : [];
  const rawTopic: unknown = room.currentState.getStateEvents(EventType.RoomTopic, "")?.getContent().topic;
  const topic = typeof rawTopic === "string" ? rawTopic : undefined;

  // Who has read up to which message. Ignored people's messages aren't shown, nor are their receipts.
  const receiptsVersion = useReceiptsVersion(client, room);
  const me = client.getUserId()!;
  const readers = useMemo(
    () => {
      const placed = placeReceipts(room, events, me, (e) => timelineKind(e) === "message" && !ignored.has(e.getSender() ?? ""));
      for (const [id, list] of placed) {
        const kept = list.filter((r) => !ignored.has(r.userId));
        if (kept.length) placed.set(id, kept);
        else placed.delete(id);
      }
      return placed;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- receiptsVersion stands for the room's receipts
    [room, events, me, ignored, receiptsVersion],
  );

  const rows: React.ReactNode[] = [];
  const shown: MatrixEvent[] = [];
  let prev: MatrixEvent | null = null;
  let lastTs: number | null = null;
  newestShown.current = null;
  // Where a jump lands: the first message from the event it found.
  const landingAt = landing ? landingIndex(events, landing, (e) => timelineKind(e) === "message") : -1;
  const landingId = landingAt >= 0 ? events[landingAt].getId() ?? null : null;
  for (const event of events) {
    const kind = timelineKind(event);
    if (kind === "hidden") continue;
    // Messages and calls from people you've ignored, already loaded before you did.
    if ((kind === "message" || isCallNotice(event)) && ignored.has(event.getSender() ?? "")) continue;
    const ts = event.getTs();
    if (lastTs === null || !sameDay(lastTs, ts)) {
      rows.push(
        <div key={`day-${ts}`} className="day-divider" role="separator">
          <button
            type="button"
            className="day-jump"
            aria-haspopup="menu"
            aria-label={`${formatDay(ts)}: jump to a date`}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setJumpMenu({ x: r.left, y: r.bottom + 4, from: e.currentTarget });
            }}
          >
            {formatDay(ts)}
          </button>
        </div>,
      );
      prev = null;
    }
    lastTs = ts;
    if (kind === "state") {
      const line = describeStateSafely(room, event);
      if (line) {
        rows.push(<div key={event.getId()} id={event.getId() ? `evt-${event.getId()}` : undefined} className="state-line">{line}</div>);
        newestShown.current = event;
      }
      prev = null;
      continue;
    }
    if (unreadFrom && event.getId() === unreadFrom) {
      rows.push(
        <div key="unread-line" className="day-divider unread-line" role="separator" aria-label="Unread messages from here">
          New
        </div>,
      );
      prev = null;
    }
    const continuation =
      !!prev && prev.getSender() === event.getSender() && ts - prev.getTs() < GROUP_WINDOW_MS && !event.isRedacted();
    const key = event.getTxnId() ?? event.getId();
    shown.push(event);
    rows.push(
      <ErrorBoundary key={key} fallback={<div className="state-line">This message couldn't be shown.</div>}>
        <Message
          room={room}
          event={event}
          continuation={continuation}
          onReply={reply}
          onQuote={quoteMessage}
          onEdit={startEdit}
          onOpenPerson={openPerson}
          onOpenThread={threads ? openThread : undefined}
          readers={readers.get(event.getId() ?? "")}
        />
      </ErrorBoundary>,
    );
    prev = event;
    newestShown.current = event;
  }

  // Once the landing message is on screen: bring it into view and mark it
  // for a moment. If none follows the event in history, newer messages load
  // (above); if none follows it even in the present, show the latest.
  const highlight = useRef<{ el: HTMLElement; timer: number } | null>(null);
  useLayoutEffect(() => {
    if (!landing) return;
    if (!landingId) {
      if (atPresent && !events.some((e) => e.getId() === landing)) {
        // Not in what's loaded at all: settle at the latest.
        setLanding(null);
        scroller.current?.scrollTo({ top: 0 });
      } else if (atPresent || newerFailed) {
        // Nothing more to load: settle here, at the end of what's loaded.
        setLanding(null);
      } else {
        void loadNewer();
      }
      return;
    }
    const el = document.getElementById(`evt-${landingId}`);
    setLanding(null);
    if (!el) return;
    el.scrollIntoView({ block: "center" });
    grown.current = null;
    noteAnchor();
    if (highlight.current) {
      window.clearTimeout(highlight.current.timer);
      highlight.current.el.classList.remove("jump-target");
    }
    el.classList.add("jump-target");
    const timer = window.setTimeout(() => {
      el.classList.remove("jump-target");
      highlight.current = null;
    }, 2500);
    highlight.current = { el, timer };
  }, [landing, landingId, events, atPresent, newerFailed, loadNewer, loadingOlder, noteAnchor]);

  return (
    <PinsContext.Provider value={joined ? pinsHere : null}>
    <section className={`room ${threadId ? "threaded" : ""}`} aria-label={name}>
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
          <span className="pill head-encrypted" title={cryptoOff ?? "Messages here are end-to-end encrypted"}>
            <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden><rect x="5" y="10.5" width="14" height="10" rx="2.5" fill="none" stroke="currentColor" strokeWidth="2"/><path d="M8.5 10.5V8a3.5 3.5 0 017 0v2.5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
            <span className="pill-text">Encrypted</span>
          </span>
        )}
        {canCall && (
          <button
            className="icon-btn head-wide"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setCallMenu({ x: r.left, y: r.bottom + 4, from: e.currentTarget });
            }}
            aria-haspopup="menu"
            aria-label="Call"
            data-tip="Call"
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M6.5 3.5l3 .7 1 4-2 1.6a12 12 0 005.7 5.7l1.6-2 4 1 .7 3c-.4 1.7-1.8 3-3.6 3C9.5 20.5 3.5 14.5 3.5 7.1c0-1.8 1.3-3.2 3-3.6z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"/></svg>
          </button>
        )}
        {joined && (
          <button
            className="icon-btn head-wide"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setJumpMenu({ x: r.left, y: r.bottom + 4, from: e.currentTarget });
            }}
            aria-haspopup="menu"
            aria-label="Jump to date"
            data-tip="Jump to date"
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><rect x="4" y="5.5" width="16" height="14.5" rx="2.5" fill="none" stroke="currentColor" strokeWidth="1.8"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/><circle cx="12" cy="14.8" r="1.6" fill="currentColor"/></svg>
          </button>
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
          <button className="icon-btn head-wide" onClick={(e) => setSettingsFrom(e.currentTarget)} data-tip="Room settings" aria-label="Room settings">
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M18.43 9.49 L20.99 10.03 L20.99 13.97 L18.43 14.51 L18.32 14.77 L19.75 16.96 L16.96 19.75 L14.77 18.32 L14.51 18.43 L13.97 20.99 L10.03 20.99 L9.49 18.43 L9.23 18.32 L7.04 19.75 L4.25 16.96 L5.68 14.77 L5.57 14.51 L3.01 13.97 L3.01 10.03 L5.57 9.49 L5.68 9.23 L4.25 7.04 L7.04 4.25 L9.23 5.68 L9.49 5.57 L10.03 3.01 L13.97 3.01 L14.51 5.57 L14.77 5.68 L16.96 4.25 L19.75 7.04 L18.32 9.23Z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round"/><circle cx="12" cy="12" r="2.8" fill="none" stroke="currentColor" strokeWidth="1.6"/></svg>
          </button>
        )}
        {joined && (
          // On a narrow screen, jump to date and room settings fold into
          // this menu, so the room's name keeps most of the row.
          <button
            className="icon-btn head-narrow"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMoreMenu({ x: r.right, y: r.bottom + 4, from: e.currentTarget });
            }}
            aria-haspopup="menu"
            aria-label="More room options"
          >
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><circle cx="5.5" cy="12" r="1.7" fill="currentColor"/><circle cx="12" cy="12" r="1.7" fill="currentColor"/><circle cx="18.5" cy="12" r="1.7" fill="currentColor"/></svg>
          </button>
        )}
      </header>
      {callMenu && canCall && (
        <ContextMenu x={callMenu.x} y={callMenu.y} label="Call" returnFocus={callMenu.from} trigger={callMenu.from} onClose={() => setCallMenu(null)} items={callItems} />
      )}
      {moreMenu && (
        <ContextMenu
          x={moreMenu.x}
          y={moreMenu.y}
          label="More room options"
          returnFocus={moreMenu.from}
          trigger={moreMenu.from}
          onClose={() => setMoreMenu(null)}
          items={[
            ...callItems,
            {
              label: "Jump to date",
              onSelect: () => {
                const from = moreMenu.from;
                const r = from.getBoundingClientRect();
                setJumpMenu({ x: r.right, y: r.bottom + 4, from });
              },
            },
            { label: "Room settings", onSelect: () => setSettingsFrom(moreMenu.from) },
          ]}
        />
      )}
      {joined && <CallBar room={room} />}
      {joined && <PinnedBar room={room} ids={pins.ids} onJump={(id) => void jumpToEvent(id)} />}
      {threadId && joined && (
        <ThreadPanel key={threadId} room={room} threadId={threadId} focus={threadFocus} onClose={closeThread} onOpenPerson={openPersonInThread} mention={mention && mention.thread === threadId ? mention : null} />
      )}
      {settingsFrom && joined && <RoomSettingsPanel room={room} onClose={closeSettings} returnFocus={settingsFrom} />}
      {showSearch && joined && (
        <SearchPanel
          room={room}
          onClose={closeSearch}
          onJump={(id) => {
            closeSearch();
            void jumpToEvent(id);
          }}
        />
      )}
      {/* Only members may read the member list (an invite shows stripped state alone). */}
      {person ? (
        <PersonPanel
          room={room}
          userId={person.id}
          onClose={closePerson}
          onBack={person.fromList && showPeople ? backToPeople : undefined}
          onMention={
            joined
              ? (userId, name) => {
                  const inThread = !!person.inThread && !!threadId;
                  closePerson();
                  setMention({ userId, name, thread: inThread ? threadId : null });
                }
              : undefined
          }
        />
      ) : (
        showPeople &&
        joined && <MembersPanel room={room} onClose={closePeople} onOpenPerson={(id) => setPerson({ id, fromList: true })} />
      )}

      {jumpMenu && (
        <JumpMenu
          x={jumpMenu.x}
          y={jumpMenu.y}
          returnFocus={jumpMenu.from}
          onJump={(ts) => void jumpTo(ts)}
          onPickDate={() => {
            setJumpMenu(null);
            setPickingDate(true);
          }}
          onClose={() => setJumpMenu(null)}
        />
      )}
      {pickingDate && <JumpDateDialog onJump={(ts) => void jumpTo(ts)} onClose={() => setPickingDate(false)} />}
      {(jumping || jumpError) && (
        <div className="banner" role={jumpError ? "alert" : "status"}>
          {jumpError ?? "Finding that date…"}
          {jumpError && (
            <button className="btn-link" onClick={() => setJumpError(null)}>
              Dismiss
            </button>
          )}
        </div>
      )}
      {(!atPresent || away) && (
        <button className="jump-latest btn btn-sm" onClick={jumpToBottom}>
          {!atPresent ? "Jump to latest ↓" : unseen > 0 ? `${unseen} new message${unseen === 1 ? "" : "s"} ↓` : "Jump to bottom ↓"}
        </button>
      )}

      <div className="timeline-scroller" ref={scroller} onScroll={onScroll} onWheel={() => (wheeled.current = performance.now())} onPointerDown={notWheeling} onKeyDown={notWheeling}>
        <div className="timeline" onClick={followLink}>
          {/* There while there's more, so that its coming and going moves nothing. */}
          {canLoadOlder && !(olderFailed && !loadingOlder) && (
            <div className="state-line">{loadingOlder ? <span className="patient">Loading earlier messages…</span> : "\u00a0"}</div>
          )}
          {olderFailed && !loadingOlder && (
            <div className="state-line" role="alert">
              Couldn't load earlier messages.{" "}
              <button className="btn-link" onClick={() => void loadOlder("retry")}>
                Try again
              </button>
            </div>
          )}
          {!canLoadOlder &&
            (predecessor ? (
              <div className="timeline-start">
                This room continues an older one. <UpgradeLink to={predecessor} label="See older messages" askToJoin />
              </div>
            ) : (
              <div className="timeline-start">This is the start of {name}.</div>
            ))}
          <ShownMessages.Provider value={shown}>{rows}</ShownMessages.Provider>
          {loadingNewer && <div className="state-line patient">Loading later messages…</div>}
          {newerFailed && !loadingNewer && (
            <div className="state-line" role="alert">
              Couldn't load later messages.{" "}
              <button className="btn-link" onClick={() => void loadNewer(true)}>
                Try again
              </button>
            </div>
          )}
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
      ) : successor ? (
        <div className="composer-note" role="status">
          This room has been replaced and is no longer active. <UpgradeLink to={successor} label="Go to the new room" button />
          {successor.reason && (
            <span className="upgrade-reason" title={successor.reason}>
              {successor.reason}
            </span>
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
          mention={mention && mention.thread === null ? mention : null}
        />
      )}
    </section>
    </PinsContext.Provider>
  );
}

/**
 * Opens the room before or after this one in an upgrade, joining it first
 * if need be. With `askToJoin`, a room we aren't in is named, and joined
 * only once that's confirmed: anyone who could set this room's state chose it.
 */
function UpgradeLink({ to, label, button, askToJoin }: { to: Successor | Predecessor; label: string; button?: boolean; askToJoin?: boolean }) {
  const client = useClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const joined = client.getRoom(to.roomId)?.getMyMembership() === KnownMembership.Join;
  if (asking && !joined) {
    return (
      <span className="upgrade-ask">
        To see it, you'd join <code>{to.roomId}</code>.{" "}
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void go()} disabled={busy}>
          {busy ? "Joining…" : "Join"}
        </button>{" "}
        <button type="button" className="btn btn-sm" onClick={() => setAsking(false)} disabled={busy}>
          Cancel
        </button>
        {error && (
          <span className="form-error" role="alert">
            {" "}
            {error}
          </span>
        )}
      </span>
    );
  }
  async function go() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await enterRoom(client, to);
      navigate({ roomId: to.roomId, eventId: "eventId" in to ? to.eventId : undefined });
    } catch (err) {
      setError(`Couldn't open it: ${(err as Error).message || "unknown error"}`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className={button ? "btn btn-primary btn-sm" : "btn-link"}
        onClick={() => (askToJoin && !joined ? setAsking(true) : void go())}
        disabled={busy}
      >
        {busy ? "Opening…" : label}
      </button>
      {error && (
        <span className="form-error" role="alert">
          {" "}
          {error}
        </span>
      )}
    </>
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

/** The id of the last event the server has (not one still sending). */
function lastDelivered(events: MatrixEvent[]): string | null {
  return [...events].reverse().find((e) => e.getId() && !e.status)?.getId() ?? null;
}
