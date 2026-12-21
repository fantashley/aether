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
import { previewText, senderName, timelineKind } from "./events";

// Desktop notifications, as Element shows them: for new messages your push
// rules say to notify about (DMs, mentions, keywords, rooms set to all
// messages), not while you're looking at that room.

const SETTING = "aether.notifications";

/** Whether the person turned notifications on here (the browser may still say no). */
export function notificationsWanted(): boolean {
  return localStorage.getItem(SETTING) === "on";
}

/** Notifications can be shown: wanted, and allowed by the browser. */
export function notificationsOn(): boolean {
  return notificationsWanted() && typeof Notification !== "undefined" && Notification.permission === "granted";
}

/** Turn notifications on (asking the browser) or off; returns whether they're now on. */
export async function setNotifications(on: boolean): Promise<boolean> {
  if (!on) {
    localStorage.setItem(SETTING, "off");
    return false;
  }
  if (typeof Notification === "undefined") return false;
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
  const open = new Set<Notification>();
  let stopped = false;

  const show = (event: MatrixEvent, room: Room) => {
    const id = event.getId();
    if (stopped || !id || seen.has(id) || !notificationsOn()) return;
    if (!shouldNotify(client, event, room)) return;
    if (isViewing(room.roomId) && document.visibilityState === "visible" && document.hasFocus()) return;
    seen.add(id);
    const sender = senderName(room, event.getSender() ?? "");
    const direct = room.getJoinedMemberCount() <= 2;
    const n = new Notification(room.name, {
      body: direct ? previewText(event) : `${sender}: ${previewText(event)}`,
      tag: room.roomId, // One per room: a newer message replaces the older one.
    });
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
    if (event.isBeingDecrypted() || event.shouldAttemptDecryption()) {
      // Push rules look at the content: wait for it.
      event.once(MatrixEventEvent.Decrypted, () => show(event, room));
      return;
    }
    show(event, room);
  };

  client.on(RoomEvent.Timeline, onTimeline);
  return () => {
    stopped = true;
    client.off(RoomEvent.Timeline, onTimeline);
    for (const n of open) n.close();
  };
}
