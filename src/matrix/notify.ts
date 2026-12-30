import {
  ClientEvent,
  EventType,
  KnownMembership,
  MatrixEventEvent,
  Method,
  RoomEvent,
  SyncState,
  type IRoomTimelineData,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from "matrix-js-sdk";
import { roomDisplayName, settledRoomName } from "./roomName";
import { isCallingYou, isCallNotice, ringsUntil } from "./calls";
import { previewText, senderName, timelineKind } from "./events";
import { threadsOn, viewingThread } from "./threads";
import { isPushFor, namePushes, pushing, startPush, stopPush } from "./push";
import { clearPushes, isIOSApp, isNative, notificationsAllowed, onNotificationTap, shownPushes, type NotifiedAbout } from "../native";

// Desktop notifications, as Element shows them: for new messages your push
// rules say to notify about (DMs, mentions, keywords, rooms set to all
// messages), for invites and for calls, not while you're looking at that room.

const SETTING = "aether.notifications";

/** Whether the person turned notifications on here (the browser may still say no). */
export function notificationsWanted(): boolean {
  return localStorage.getItem(SETTING) === "on";
}

// Chrome on Android, and the browsers made from it, show notifications only
// from a service worker, which Aether doesn't have. Also set once
// `new Notification()` throws, for any other that does the same.
let pageNotificationsBroken = !isNative && /Android.*Chrome\//.test(navigator.userAgent);

/** Whether this browser can show notifications from the page. */
export function notificationsSupported(): boolean {
  return typeof Notification !== "undefined" && !pageNotificationsBroken;
}

/** Notifications can be shown: wanted, and allowed by the browser. */
export function notificationsOn(): boolean {
  return notificationsWanted() && notificationsSupported() && Notification.permission === "granted";
}

/** Whether to offer to turn notifications on: they could be, and the person hasn't said whether to here. */
export function notificationsUndecided(): boolean {
  return localStorage.getItem(SETTING) === null && notificationsSupported() && Notification.permission !== "denied" && canConstruct();
}

let tried = false;
/**
 * Whether `new Notification()` works, by making one while it isn't allowed:
 * that shows nothing. Chrome on an Android tablet can say it's a computer's.
 */
function canConstruct(): boolean {
  // The app's own shows it without asking about permission.
  if (!tried && !isNative && Notification.permission === "default") {
    tried = true;
    try {
      new Notification("Aether");
    } catch {
      pageNotificationsBroken = true;
    }
  }
  return !pageNotificationsBroken;
}

/** Be told when notifications are turned on or off here, until the returned function is called. */
export function onNotificationSetting(tell: () => void): () => void {
  settingWatchers.add(tell);
  return () => void settingWatchers.delete(tell);
}

/** Told when notifications are turned on or off here. */
const settingWatchers = new Set<() => void>();
function saveSetting(value: "on" | "off") {
  localStorage.setItem(SETTING, value);
  for (const tell of settingWatchers) tell();
}

/** The browser's question while it's open, and a count of what the person chose here: the last choice stands. */
let asking: Promise<NotificationPermission> | null = null;
let choices = 0;

/** Turn notifications on (asking the browser) or off; returns whether they're now on. */
export async function setNotifications(on: boolean): Promise<boolean> {
  const choice = ++choices;
  if (!on) {
    saveSetting("off");
    return false;
  }
  if (!notificationsSupported()) return false;
  let permission = Notification.permission;
  if (permission === "default") {
    asking ??= Notification.requestPermission().finally(() => (asking = null));
    permission = await asking;
    if (choice !== choices) return notificationsOn();
  }
  saveSetting(permission === "granted" ? "on" : "off");
  return permission === "granted";
}

/** How long a call waits for what you or the caller sent to become readable: it may say the call is over for you. */
const UNREAD_WAIT_MS = 3000;
const UNREAD_CHECK_MS = 50;

/** How long after a sync the rooms' names are saved for pushes. */
const NAMES_WAIT_MS = 2000;

/** Live messages older than this (delayed, or caught up after being offline) don't notify. */
const MAX_AGE_MS = 5 * 60_000;

/** Whether `event`, just arrived live in `room`, should notify (before checking where the person is looking). */
export function shouldNotify(client: MatrixClient, event: MatrixEvent, room: Room, now = Date.now()): boolean {
  if (event.getSender() === client.getUserId()) return false;
  if (room.getMyMembership() !== KnownMembership.Join) return false;
  if (timelineKind(event) !== "message" || event.isRedacted()) return false;
  if (now - event.getTs() > MAX_AGE_MS) return false;
  return !!client.getPushActionsForEvent(event, true)?.notify;
}

/** Whether a receipts event, which can hold several people's, holds one by `userId`. */
function isReceiptBy(receipt: MatrixEvent, userId: string | null): boolean {
  if (!userId) return false;
  const inside = (v: unknown): unknown[] => (v && typeof v === "object" ? Object.values(v) : []);
  return inside(receipt.getContent()).some((byType) => inside(byType).some((byUser) => !!byUser && typeof byUser === "object" && userId in byUser));
}

/** Your invite to `room`, if you have one now and your push rules say to notify about it. */
export function inviteToNotify(client: MatrixClient, room: Room): MatrixEvent | null {
  const me = client.getUserId();
  if (!me || room.getMyMembership() !== KnownMembership.Invite) return null;
  const invite = room.currentState.getStateEvents(EventType.RoomMember, me);
  if (!invite || invite.getSender() === me) return null;
  return client.getPushActionsForEvent(invite, true)?.notify ? invite : null;
}

/**
 * Show notifications for this client until the returned function is called.
 * `isViewing(roomId)` says whether the person is looking at that room now;
 * `onOpen` opens a room, and the message when it's a thread reply (a
 * notification was clicked).
 *
 * Messages in the room's own timeline are seen as they arrive in it. A
 * thread's replies are seen as they arrive from sync instead: a thread adds
 * replies to its timeline as live when it's first loaded, old ones included.
 */
export function watchNotifications(
  client: MatrixClient,
  { isViewing, onOpen }: { isViewing(roomId: string): boolean; onOpen(target: { roomId: string; eventId?: string }): void },
): () => void {
  const seen = new Set<string>();
  // Per room, the newest notification scheduled: one room shares one
  // notification (its tag), so an older message must never replace it,
  // even one that was waiting (for a name, or to decrypt) and is ready late.
  // "Newer" is the order messages arrived in the live timeline, not their
  // timestamps, which another server's clock sets.
  let arrivals = 0;
  const arrival = new WeakMap<MatrixEvent, number>();
  const latest = new Map<string, { n: number }>();
  // What the sync under way brought. Its receipts, which come after its
  // messages, may say you've read them: all of it is looked at once it's
  // taken in, in the order it came.
  let unsynced: { event: MatrixEvent; look: () => void }[] = [];
  let syncing = false;
  const onceSynced = (event: MatrixEvent, look: () => void) => (syncing ? void unsynced.push({ event, look }) : look());
  // Those whose place is only their timeline's so far: onSync says the server's.
  const unplaced = new Set<MatrixEvent>();
  // What's shown, and which message (or invite, or call) each is about.
  const open = new Map<Notification, { event: MatrixEvent; room: Room }>();
  // Encrypted events waiting for a successful decryption, with how to stop waiting.
  const waiting = new Map<MatrixEvent, () => void>();
  // The same, for those that may turn out to be calls.
  const waitingCalls = new Map<MatrixEvent, () => void>();
  // Per room, the call notified last, while it may still turn out to be over for you.
  const ringing = new Map<string, { event: MatrixEvent; until: number; n: Notification }>();
  let stopped = false;

  // Never let a notification problem reach the SDK's sync handling.
  const report = (err: unknown) => console.warn("Couldn't show a notification", err);
  const show = (event: MatrixEvent, room: Room, threadId?: string) => {
    try {
      display(event, room, threadId);
    } catch (err) {
      report(err);
    }
  };

  // A thread reply is skipped only while that thread's latest replies are
  // on screen; looking at the room isn't looking at its threads.
  const viewing = (room: Room, threadId?: string) =>
    (threadId ? viewingThread(room.roomId, threadId) : isViewing(room.roomId)) && document.visibilityState === "visible" && document.hasFocus();

  // While the iPhone app isn't on screen, Apple's push service notifies
  // instead, even while this still runs. Once it's back, what push didn't
  // show is notified here after all: iOS shows none that come from then on.
  // (Calls are always notified here too: they're worth saying more about.)
  const hidden = () => document.visibilityState !== "visible";
  const leftToPush = new Map<string, () => void>();
  /** Whether push has shown this. An invite doesn't say its ID, but nothing else is pushed from a room you're invited to. */
  const pushedAlready = async (room: Room, eventId?: string) =>
    (await shownPushes().catch(() => [])).some((p) => p.roomId === room.roomId && (!eventId || p.eventId === eventId) && isPushFor(client, p.tag));

  /** Whether you've read `event`, here or on another device. An invite has no ID, and isn't read but answered. */
  const isRead = (event: MatrixEvent, room: Room) => {
    const me = client.getUserId();
    const id = event.getId();
    return !!me && !!id && room.hasUserReadEvent(me, id);
  };

  const display = (event: MatrixEvent, room: Room, threadId?: string, notPushed = false) => {
    const id = event.getId();
    if (stopped || !id || seen.has(id) || !notificationsOn()) return;
    if (!shouldNotify(client, event, room) || isRead(event, room)) return;
    if (viewing(room, threadId)) return;
    if (pushing(client)) {
      if (hidden()) return void leftToPush.set(id, () => show(event, room, threadId));
      if (!notPushed) return void pushedAlready(room, id).then((yes) => yes || display(event, room, threadId, true)).catch(report);
    }
    seen.add(id);
    const prev = latest.get(room.roomId);
    const mine = { n: arrival.get(event) ?? ++arrivals };
    if (prev && mine.n < prev.n) return;
    latest.set(room.roomId, mine);
    // A notification's title can't change once shown: while a 1:1's
    // display name is being looked up, wait briefly for it, then check
    // again that the notification is still wanted.
    const title = settledRoomName(client, room);
    if (typeof title === "string") return present(event, room, title, threadId);
    title
      .then((t) => {
        if (stopped || !notificationsOn() || viewing(room, threadId) || isRead(event, room)) return;
        // A newer message in the room was notified meanwhile.
        if (latest.get(room.roomId) !== mine) return;
        present(event, room, t, threadId);
      })
      .catch(report);
  };

  const present = (event: MatrixEvent, room: Room, title: string, threadId?: string) => {
    const sender = senderName(room, event.getSender() ?? "");
    const direct = room.getJoinedMemberCount() <= 2;
    const invite = event.getType() === EventType.RoomMember;
    const call = event.getType() === EventType.RTCNotification;
    // A thread reply opens its thread, at the reply.
    const target = threadId ? { roomId: room.roomId, eventId: event.getId()! } : { roomId: room.roomId };
    let n: Notification;
    try {
      n = new Notification(title, {
        data: { userId: client.getUserId(), target } satisfies NotifiedAbout,
        body: invite ? `${sender} invited you` : call ? (direct ? "Calling you" : `${sender} started a call`) : direct ? previewText(event) : `${sender}: ${previewText(event)}`,
        tag: room.roomId, // One per room: a newer message replaces the older one.
      });
    } catch (err) {
      pageNotificationsBroken = true;
      throw err;
    }
    open.set(n, { event, room });
    n.onclose = () => open.delete(n);
    n.onclick = () => {
      window.focus();
      onOpen(target);
      n.close();
    };
    return n;
  };

  const onTimeline = (
    event: MatrixEvent,
    room: Room | undefined,
    toStart: boolean | undefined,
    removed: boolean,
    data: IRoomTimelineData,
  ) => {
    // A receipt that came before its message is taken in with it, which no receipt event tells.
    if (room) closeRead(room);
    // Only what arrives live while syncing: not history, nor the first sync's backlog.
    if (!room || toStart || removed || !data.liveEvent || client.getSyncState() !== SyncState.Syncing) return;
    // A thread's timeline: its replies are seen from sync (onSync).
    if (data.timeline?.getTimelineSet().thread) return;
    if (!arrival.has(event)) {
      arrival.set(event, ++arrivals);
      unplaced.add(event);
    }
    unsynced.push({ event, look: () => arrived(event, room) });
  };

  // Each event a sync delivers, once all it brought to the room is in place:
  // here, only calls and a thread's replies.
  const onSync = (event: MatrixEvent) => {
    if (client.getSyncState() !== SyncState.Syncing) return;
    const room = client.getRoom(event.getRoomId());
    if (!room) return;
    syncing = true;
    // At once: a call that rings out before the sync is done would stay as missed.
    void stopRinging(event, room).catch(report);
    if (event.isState()) return;
    // Its place is when it first came, not when it's decrypted or comes again.
    // This is the order the server gave: timelines take in a room's messages
    // before its threads'.
    if (!arrival.has(event) || unplaced.delete(event)) arrival.set(event, ++arrivals);
    const call = () => {
      void stopRinging(event, room).catch(report);
      if (isCallNotice(event)) onceSynced(event, () => void showCall(event, room).catch(report));
    };
    if (undecrypted(event)) awaitDecryption(event, call, waitingCalls);
    else call();
    if (!threadsOn(client)) return;
    const where = room.eventShouldLiveIn(event);
    if (where.shouldLiveInRoom || !where.threadId) return;
    const { threadId } = where;
    onceSynced(event, () => arrived(event, room, threadId));
  };

  const arrived = (event: MatrixEvent, room: Room, threadId?: string) => {
    if (!arrival.has(event)) arrival.set(event, ++arrivals);
    if (undecrypted(event)) {
      awaitDecryption(event, () => show(event, room, threadId), waiting);
      return;
    }
    show(event, room, threadId);
  };

  const undecrypted = (event: MatrixEvent) => event.isBeingDecrypted() || event.shouldAttemptDecryption() || event.isDecryptionFailure();

  // Push rules look at the content, so an encrypted message is judged once
  // it decrypts. A failure (a missing key, say) can be followed by a retry
  // when the key arrives: keep listening through failures until the message
  // is too old to notify about anyway.
  const awaitDecryption = (event: MatrixEvent, then: () => void, waiting: Map<MatrixEvent, () => void>) => {
    if (waiting.has(event)) return;
    const onDecrypted = () => {
      if (event.isDecryptionFailure()) return;
      done();
      then();
    };
    const remaining = Math.max(0, event.getTs() + MAX_AGE_MS - Date.now());
    const timer = setTimeout(() => done(), remaining);
    const done = () => {
      clearTimeout(timer);
      event.off(MatrixEventEvent.Decrypted, onDecrypted);
      waiting.delete(event);
    };
    waiting.set(event, done);
    event.on(MatrixEventEvent.Decrypted, onDecrypted);
  };

  // A call notifies as mentions do, though servers have no push rule for one
  // yet. Whether it's still for you is asked again after each wait: it may
  // have been answered, declined or taken back meanwhile.
  const showCall = async (event: MatrixEvent, room: Room) => {
    const id = event.getId();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const mine = { n: arrival.get(event) ?? ++arrivals };
    // What you or the caller sent with it, or since, may say it's been
    // answered, declined or taken back: read that first, where it's
    // encrypted. A key can be late, but the call can't wait for long:
    // stopRinging handles what's read later.
    let checks = UNREAD_WAIT_MS / UNREAD_CHECK_MS;
    const settled = async () => {
      await Promise.resolve(); // The rest of its sync is still being gone through.
      for (; checks > 0 && !stopped; checks--) {
        const unread = [...waitingCalls.keys()].filter((e) => about(event, e));
        if (!unread.length) return;
        for (const e of unread) void client.decryptEventIfNeeded(e).catch(() => {});
        await new Promise((ok) => setTimeout(ok, UNREAD_CHECK_MS));
      }
    };
    const wanted = async () => {
      await settled();
      return (await isCallingYou(client, event, room)) && !stopped && notificationsOn() && !viewing(room);
    };
    if (!(await wanted())) return;
    const prev = latest.get(room.roomId);
    if (prev && mine.n < prev.n) return;
    latest.set(room.roomId, mine);
    const title = await settledRoomName(client, room);
    if (!(await wanted()) || latest.get(room.roomId) !== mine) return;
    ringing.set(room.roomId, { event, until: ringsUntil(event), n: present(event, room, title) });
  };

  /** Whether `event` may change what a call notice says: it's from you or the caller, in the same room. */
  const about = (notice: MatrixEvent, event: MatrixEvent) =>
    event !== notice && event.getRoomId() === notice.getRoomId() && [client.getUserId(), notice.getSender()].includes(event.getSender());

  // A call answered or declined on another device, or taken back, needs no
  // notification any more. One that rang out keeps it: you missed it.
  const stopRinging = async (event: MatrixEvent, room: Room) => {
    const call = ringing.get(room.roomId);
    if (!call || !about(call.event, event)) return;
    await Promise.resolve(); // Just decrypted: let the SDK file it first.
    const rangOut = () => Date.now() >= call.until;
    if (rangOut()) return;
    if ((await isCallingYou(client, call.event, room)) || rangOut()) return;
    if (ringing.get(room.roomId) === call) ringing.delete(room.roomId);
    call.n.close();
  };

  // Invites aren't in any timeline: they're told from your membership
  // changing, once the sync that changed it has been taken in (until then the
  // room may not be in the store, and the same sync may answer the invite).
  // Ones already there when the app starts don't notify.
  // Per room, the invite you have and its place among arrivals: one that's
  // withdrawn, answered or followed by another is no longer the one here.
  const invites = new Map<string, { n: number }>();
  const invited = new Set<string>();
  const onMembership = (room: Room, membership: string, before?: string) => {
    invites.delete(room.roomId);
    invited.delete(room.roomId);
    // Declined, or taken back: what push shows of the room is about the invite.
    if (isIOSApp && before === KnownMembership.Invite && membership === KnownMembership.Leave && !hidden())
      void clearPushesIf(async (p) => p.roomId === room.roomId && isPushFor(client, p.tag)).catch(() => {});
    if (membership !== KnownMembership.Invite || client.getSyncState() !== SyncState.Syncing) return;
    invites.set(room.roomId, { n: ++arrivals });
    invited.add(room.roomId);
  };
  const onSynced = (state: SyncState, before?: SyncState | null) => {
    if (state !== SyncState.Syncing) return;
    if (before !== SyncState.Syncing) updatePush(); // Connected again: it may have failed for want of that.
    const brought = unsynced.sort((a, b) => arrival.get(a.event)! - arrival.get(b.event)!);
    unsynced = [];
    unplaced.clear();
    syncing = false;
    for (const { look } of brought) {
      try {
        look();
      } catch (err) {
        report(err);
      }
    }
    const ids = [...invited];
    invited.clear();
    for (const id of ids) {
      const room = client.getRoom(id);
      if (room) void showInvite(room).catch(report);
    }
    saveNamesSoon();
    if (checkPushes && !hidden()) {
      checkPushes = false;
      void clearReadPushes().catch(() => {});
    }
  };
  const showInvite = async (room: Room) => {
    const mine = invites.get(room.roomId);
    if (pushing(client) && hidden()) return void leftToPush.set(room.roomId, () => void showInvite(room).catch(report));
    const wanted = () =>
      stopped || !mine || invites.get(room.roomId) !== mine || !notificationsOn() || viewing(room) ? null : inviteToNotify(client, room);
    if (!mine || !wanted()) return;
    const prev = latest.get(room.roomId);
    if (prev && mine.n < prev.n) return;
    latest.set(room.roomId, mine);
    const title = await settledRoomName(client, room);
    // Asked again: it may have been answered, or something newer notified, while the name was looked up.
    const invite = pushing(client) && (await pushedAlready(room)) ? null : wanted();
    if (invite && latest.get(room.roomId) === mine) present(invite, room, title);
  };

  // Once you've read a message, on any device, its notification goes. A
  // call's doesn't: reading isn't answering, and stopRinging closes those.
  const closeRead = (room: Room) => {
    for (const [n, about] of [...open]) {
      if (about.room.roomId !== room.roomId || about.event.getType() === EventType.RTCNotification) continue;
      if (!isRead(about.event, room)) continue;
      open.delete(n);
      n.close();
    }
  };
  const onReceipt = (receipt: MatrixEvent, room: Room) => {
    if (!isReceiptBy(receipt, client.getUserId())) return;
    closeRead(room);
    checkPushes = isIOSApp;
  };

  // The same for those pushed while the app wasn't on screen.
  let checkPushes = isIOSApp;
  type Push = Awaited<ReturnType<typeof shownPushes>>[number];
  const clearPushesIf = async (over: (p: Push) => Promise<boolean>) => {
    const shown = await shownPushes();
    const are = await Promise.all(shown.map((p) => over(p).catch(() => false)));
    const gone = shown.filter((_, i) => are[i]).map((p) => p.id);
    if (gone.length && !stopped) await clearPushes(gone);
  };
  /** Whether each of the last messages the server had something to notify about has been read, on any device. */
  const readOnServer = async () => {
    const { notifications } = await client.http.authedRequest<{ notifications: { read: boolean; event: { event_id: string } }[] }>(Method.Get, "/notifications", { limit: "100" });
    return new Map(notifications.map((n) => [n.event.event_id, n.read]));
  };
  /** Invites pushed and since accepted, by event. The server doesn't say whether one was read. */
  const accepted = new Map<string, Promise<boolean>>();
  const isAccepted = (roomId: string, eventId: string) => {
    let is = accepted.get(eventId);
    if (!is) {
      accepted.set(eventId, (is = client.fetchRoomEvent(roomId, eventId).then((e) => e.type === EventType.RoomMember && e.state_key === client.getUserId())));
      is.catch(() => accepted.delete(eventId));
    }
    return is;
  };
  const clearReadPushes = () => {
    let server: ReturnType<typeof readOnServer> | undefined;
    return clearPushesIf(async ({ roomId, eventId, tag }) => {
      if (!isPushFor(client, tag)) return pushing(client); // Someone's who was signed in here before.
      const room = client.getRoom(roomId);
      if (!room || !eventId || room.getMyMembership() !== KnownMembership.Join) return false;
      const known = room.findEventById(eventId);
      if (known) return isRead(known, room);
      // Not loaded here. If the server doesn't say either, it stays.
      return (await (server ??= readOnServer())).get(eventId) ?? isAccepted(roomId, eventId);
    });
  };

  // A push says only a room's ID: keep the names where the app can add them.
  const roomNames = function* (): Generator<[string, string]> {
    for (const room of client.getRooms()) if (room.getMyMembership() === KnownMembership.Join) yield [room.roomId, roomDisplayName(client, room)];
  };
  const saveNames = () => void namePushes(client, roomNames).catch(report);
  let savingNames: ReturnType<typeof setTimeout> | undefined;
  /** Not after every one of many syncs in a row, unless iOS may suspend the app first. */
  const saveNamesSoon = () => {
    if (!isIOSApp || stopped) return;
    if (hidden()) saveNames();
    else savingNames ??= setTimeout(() => ((savingNames = undefined), saveNames()), NAMES_WAIT_MS);
  };

  // Pushes are on while notifications are.
  const updatePush = () => {
    if (!isIOSApp || stopped) return;
    if (!notificationsWanted()) return void stopPush(client);
    // Not notificationsOn: that's only as it was when the app started, and not known at once.
    notificationsAllowed().then((allowed) => {
      if (!stopped && notificationsWanted()) void (allowed ? startPush(client).then(saveNamesSoon) : stopPush(client));
    }, report);
  };
  const onVisible = () => {
    if (hidden()) return void (isIOSApp && saveNames()); // Now, or iOS may suspend the app first.
    checkPushes = isIOSApp;
    const left = [...leftToPush.values()];
    leftToPush.clear();
    for (const look of left) look();
    updatePush();
  };
  // A push says only which message it's about. A thread's reply opens its
  // thread, if it's known to be one by now.
  const onTap = ({ roomId, eventId }: NotifiedAbout["target"], tag?: string | null) => {
    if (isIOSApp && !isPushFor(client, tag)) return;
    const inThread = !isIOSApp || (eventId && client.getRoom(roomId)?.findEventById(eventId)?.threadRootId);
    onOpen(inThread ? { roomId, eventId } : { roomId });
  };

  client.on(RoomEvent.Timeline, onTimeline);
  client.on(RoomEvent.Receipt, onReceipt);
  client.on(RoomEvent.MyMembership, onMembership);
  client.on(ClientEvent.Sync, onSynced);
  client.on(ClientEvent.Event, onSync);
  document.addEventListener("visibilitychange", onVisible);
  settingWatchers.add(updatePush);
  updatePush();
  const stopTaps = onNotificationTap(client.getUserId(), onTap);
  return () => {
    stopped = true;
    unsynced = [];
    unplaced.clear();
    clearTimeout(savingNames);
    stopTaps();
    document.removeEventListener("visibilitychange", onVisible);
    settingWatchers.delete(updatePush);
    client.off(RoomEvent.Timeline, onTimeline);
    client.off(RoomEvent.Receipt, onReceipt);
    client.off(RoomEvent.MyMembership, onMembership);
    client.off(ClientEvent.Sync, onSynced);
    client.off(ClientEvent.Event, onSync);
    for (const done of [...waiting.values(), ...waitingCalls.values()]) done();
    for (const n of open.keys()) n.close();
  };
}
