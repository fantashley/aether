import {
  ClientEvent,
  EventType,
  KnownMembership,
  MatrixEventEvent,
  RoomEvent,
  SyncState,
  type IRoomTimelineData,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from "matrix-js-sdk";
import { settledRoomName } from "./roomName";
import { previewText, senderName, timelineKind } from "./events";
import { threadsOn, viewingThread } from "./threads";

// Desktop notifications, as Element shows them: for new messages your push
// rules say to notify about (DMs, mentions, keywords, rooms set to all
// messages) and for invites, not while you're looking at that room.

const SETTING = "aether.notifications";

/** Whether the person turned notifications on here (the browser may still say no). */
export function notificationsWanted(): boolean {
  return localStorage.getItem(SETTING) === "on";
}

// Set once `new Notification()` throws: some browsers (Android's Chrome)
// show notifications only from a service worker, which Aether doesn't have.
let pageNotificationsBroken = false;

/** Whether this browser can show notifications from the page. */
export function notificationsSupported(): boolean {
  return typeof Notification !== "undefined" && !pageNotificationsBroken;
}

/** Notifications can be shown: wanted, and allowed by the browser. */
export function notificationsOn(): boolean {
  return notificationsWanted() && notificationsSupported() && Notification.permission === "granted";
}

/** Turn notifications on (asking the browser) or off; returns whether they're now on. */
export async function setNotifications(on: boolean): Promise<boolean> {
  if (!on) {
    localStorage.setItem(SETTING, "off");
    return false;
  }
  if (!notificationsSupported()) return false;
  const permission = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
  localStorage.setItem(SETTING, permission === "granted" ? "on" : "off");
  return permission === "granted";
}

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
  const open = new Set<Notification>();
  // Encrypted events waiting for a successful decryption, with how to stop waiting.
  const waiting = new Map<MatrixEvent, () => void>();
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

  const display = (event: MatrixEvent, room: Room, threadId?: string) => {
    const id = event.getId();
    if (stopped || !id || seen.has(id) || !notificationsOn()) return;
    if (!shouldNotify(client, event, room)) return;
    if (viewing(room, threadId)) return;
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
        if (stopped || !notificationsOn() || viewing(room, threadId)) return;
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
    let n: Notification;
    try {
      n = new Notification(title, {
        body: invite ? `${sender} invited you` : direct ? previewText(event) : `${sender}: ${previewText(event)}`,
        tag: room.roomId, // One per room: a newer message replaces the older one.
      });
    } catch (err) {
      pageNotificationsBroken = true;
      throw err;
    }
    open.add(n);
    n.onclose = () => open.delete(n);
    n.onclick = () => {
      window.focus();
      // A thread reply opens its thread, at the reply.
      onOpen(threadId ? { roomId: room.roomId, eventId: event.getId()! } : { roomId: room.roomId });
      n.close();
    };
  };

  const onTimeline = (
    event: MatrixEvent,
    room: Room | undefined,
    toStart: boolean | undefined,
    removed: boolean,
    data: IRoomTimelineData,
  ) => {
    // Only what arrives live while syncing: not history, nor the first sync's backlog.
    if (!room || toStart || removed || !data.liveEvent || client.getSyncState() !== SyncState.Syncing) return;
    // A thread's timeline: its replies are seen from sync (onSync).
    if (data.timeline?.getTimelineSet().thread) return;
    arrived(event, room);
  };

  // Each event a sync delivers: here, only a thread's replies.
  const onSync = (event: MatrixEvent) => {
    if (client.getSyncState() !== SyncState.Syncing || event.isState() || !threadsOn(client)) return;
    const room = client.getRoom(event.getRoomId());
    if (!room) return;
    const where = room.eventShouldLiveIn(event);
    if (where.shouldLiveInRoom || !where.threadId) return;
    arrived(event, room, where.threadId);
  };

  const arrived = (event: MatrixEvent, room: Room, threadId?: string) => {
    if (!arrival.has(event)) arrival.set(event, ++arrivals);
    if (event.isBeingDecrypted() || event.shouldAttemptDecryption() || event.isDecryptionFailure()) {
      awaitDecryption(event, room, threadId);
      return;
    }
    show(event, room, threadId);
  };

  // Push rules look at the content, so an encrypted message is judged once
  // it decrypts. A failure (a missing key, say) can be followed by a retry
  // when the key arrives: keep listening through failures until the message
  // is too old to notify about anyway.
  const awaitDecryption = (event: MatrixEvent, room: Room, threadId?: string) => {
    if (waiting.has(event)) return;
    const onDecrypted = () => {
      if (event.isDecryptionFailure()) return;
      done();
      show(event, room, threadId);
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

  // Invites aren't in any timeline: they're told from your membership
  // changing, once the sync that changed it has been taken in (until then the
  // room may not be in the store, and the same sync may answer the invite).
  // Ones already there when the app starts don't notify.
  // Per room, the invite you have and its place among arrivals: one that's
  // withdrawn, answered or followed by another is no longer the one here.
  const invites = new Map<string, { n: number }>();
  const invited = new Set<string>();
  const onMembership = (room: Room, membership: string) => {
    invites.delete(room.roomId);
    invited.delete(room.roomId);
    if (membership !== KnownMembership.Invite || client.getSyncState() !== SyncState.Syncing) return;
    invites.set(room.roomId, { n: ++arrivals });
    invited.add(room.roomId);
  };
  const onSynced = (state: SyncState) => {
    if (state !== SyncState.Syncing) return;
    const ids = [...invited];
    invited.clear();
    for (const id of ids) {
      const room = client.getRoom(id);
      if (room) void showInvite(room).catch(report);
    }
  };
  const showInvite = async (room: Room) => {
    const mine = invites.get(room.roomId);
    const wanted = () =>
      stopped || !mine || invites.get(room.roomId) !== mine || !notificationsOn() || viewing(room) ? null : inviteToNotify(client, room);
    if (!mine || !wanted()) return;
    const prev = latest.get(room.roomId);
    if (prev && mine.n < prev.n) return;
    latest.set(room.roomId, mine);
    const title = await settledRoomName(client, room);
    // Asked again: it may have been answered, or something newer notified, while the name was looked up.
    const invite = wanted();
    if (invite && latest.get(room.roomId) === mine) present(invite, room, title);
  };

  client.on(RoomEvent.Timeline, onTimeline);
  client.on(RoomEvent.MyMembership, onMembership);
  client.on(ClientEvent.Sync, onSynced);
  client.on(ClientEvent.Event, onSync);
  return () => {
    stopped = true;
    client.off(RoomEvent.Timeline, onTimeline);
    client.off(RoomEvent.MyMembership, onMembership);
    client.off(ClientEvent.Sync, onSynced);
    client.off(ClientEvent.Event, onSync);
    for (const done of [...waiting.values()]) done();
    for (const n of open) n.close();
  };
}
