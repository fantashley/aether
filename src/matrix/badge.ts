import { ClientEvent, KnownMembership, MatrixEventEvent, RoomEvent, type MatrixClient } from "matrix-js-sdk";
import { badgeIcon } from "../native";

/** Unread messages in all your rooms, as Home's badge counts them (`homeUnread` in Sidebar.tsx). */
export function totalUnread(client: MatrixClient): number {
  return client
    .getVisibleRooms()
    .filter((room) => !room.isSpaceRoom() && room.getMyMembership() === KnownMembership.Join)
    .reduce((n, room) => n + (room.getUnreadNotificationCount() ?? 0), 0);
}

/** What changes the counts: a sync, reading, and decrypting, which can show a message to be a mention or not. */
const CHANGES = [ClientEvent.Sync, ClientEvent.DeleteRoom, RoomEvent.Receipt, RoomEvent.MyMembership, MatrixEventEvent.Decrypted] as const;

/**
 * Keep the unread count on the app's icon, also while notifications are off:
 * it's only a count. Until the returned function is called, which clears it.
 *
 * Not from the room list, which is redrawn once per frame: there are none
 * while the window is hidden or minimized, when the count matters most.
 */
export function watchBadge(client: MatrixClient): () => void {
  let stopped = false;
  let due = false;
  const update = () => {
    if (due) return;
    due = true;
    // Once for all that a sync changes at one go.
    queueMicrotask(() => {
      due = false;
      if (!stopped) badgeIcon(totalUnread(client));
    });
  };
  for (const change of CHANGES) client.on(change, update);
  update();
  return () => {
    stopped = true;
    for (const change of CHANGES) client.off(change, update);
    badgeIcon(0);
  };
}
