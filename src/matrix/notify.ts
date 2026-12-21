import {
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

// Desktop notifications, as Element shows them: for new messages your push
// rules say to notify about (DMs, mentions, keywords, rooms set to all
// messages), not while you're looking at that room.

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

/**
 * Show notifications for this client until the returned function is called.
 * `isViewing(roomId)` says whether the person is looking at that room now;
 * `onOpen` opens a room (a notification was clicked).
 */
export function watchNotifications(
  client: MatrixClient,
  { isViewing, onOpen }: { isViewing(roomId: string): boolean; onOpen(roomId: string): void },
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
  const show = (event: MatrixEvent, room: Room) => {
    try {
      display(event, room);
    } catch (err) {
      report(err);
    }
  };

  const viewing = (room: Room) => isViewing(room.roomId) && document.visibilityState === "visible" && document.hasFocus();

  const display = (event: MatrixEvent, room: Room) => {
    const id = event.getId();
    if (stopped || !id || seen.has(id) || !notificationsOn()) return;
    if (!shouldNotify(client, event, room)) return;
    if (viewing(room)) return;
    seen.add(id);
    const prev = latest.get(room.roomId);
    const mine = { n: arrival.get(event) ?? ++arrivals };
    if (prev && mine.n < prev.n) return;
    latest.set(room.roomId, mine);
    // A notification's title can't change once shown: while a 1:1's
    // display name is being looked up, wait briefly for it, then check
    // again that the notification is still wanted.
    const title = settledRoomName(client, room);
    if (typeof title === "string") return present(event, room, title);
    title
      .then((t) => {
        if (stopped || !notificationsOn() || viewing(room)) return;
        // A newer message in the room was notified meanwhile.
        if (latest.get(room.roomId) !== mine) return;
        present(event, room, t);
      })
      .catch(report);
  };

  const present = (event: MatrixEvent, room: Room, title: string) => {
    const sender = senderName(room, event.getSender() ?? "");
    const direct = room.getJoinedMemberCount() <= 2;
    let n: Notification;
    try {
      n = new Notification(title, {
        body: direct ? previewText(event) : `${sender}: ${previewText(event)}`,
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
      onOpen(room.roomId);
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
    if (!arrival.has(event)) arrival.set(event, ++arrivals);
    if (event.isBeingDecrypted() || event.shouldAttemptDecryption() || event.isDecryptionFailure()) {
      awaitDecryption(event, room);
      return;
    }
    show(event, room);
  };

  // Push rules look at the content, so an encrypted message is judged once
  // it decrypts. A failure (a missing key, say) can be followed by a retry
  // when the key arrives: keep listening through failures until the message
  // is too old to notify about anyway.
  const awaitDecryption = (event: MatrixEvent, room: Room) => {
    if (waiting.has(event)) return;
    const onDecrypted = () => {
      if (event.isDecryptionFailure()) return;
      done();
      show(event, room);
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

  client.on(RoomEvent.Timeline, onTimeline);
  return () => {
    stopped = true;
    client.off(RoomEvent.Timeline, onTimeline);
    for (const done of [...waiting.values()]) done();
    for (const n of open) n.close();
  };
}
