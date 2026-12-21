import { PushRuleActionName, type MatrixClient, type Room } from "matrix-js-sdk";

export const FAVORITE = "m.favourite";
export const LOW_PRIORITY = "m.lowpriority";

export function hasTag(room: Room, tag: string): boolean {
  return tag in (room.tags ?? {});
}

/**
 * Favorite or low priority, or neither: a room is in one section, so
 * turning one on turns the other off.
 */
export async function setSection(client: MatrixClient, room: Room, tag: typeof FAVORITE | typeof LOW_PRIORITY, on: boolean): Promise<void> {
  if (!on) {
    if (hasTag(room, tag)) await client.deleteRoomTag(room.roomId, tag);
    return;
  }
  const other = tag === FAVORITE ? LOW_PRIORITY : FAVORITE;
  await client.setRoomTag(room.roomId, tag, {});
  if (hasTag(room, other)) await client.deleteRoomTag(room.roomId, other);
}

/** Whether the room notifies only for mentions and keywords (a room rule that doesn't notify). */
export function mentionsOnly(client: MatrixClient, room: Room): boolean {
  try {
    const rule = client.getRoomPushRule("global", room.roomId);
    return !!rule && rule.enabled !== false && (rule.actions.length === 0 || rule.actions.includes(PushRuleActionName.DontNotify));
  } catch {
    return false; // Push rules not loaded yet.
  }
}

export async function setMentionsOnly(client: MatrixClient, room: Room, on: boolean): Promise<void> {
  await client.setRoomMutePushRule("global", room.roomId, on);
}

/** Mark everything in the room read, up to its newest event. */
export async function markRead(client: MatrixClient, room: Room): Promise<void> {
  const events = room.getLiveTimeline().getEvents();
  const newest = [...events].reverse().find((e) => e.getId() && !e.getId()!.startsWith("~"));
  if (newest) await client.sendReadReceipt(newest);
}

/** A matrix.to link to the room: by its alias if it has one, else its id with servers to join through. */
export function roomLink(room: Room): string {
  const alias = room.getCanonicalAlias();
  if (alias) return `https://matrix.to/#/${encodeURIComponent(alias)}`;
  const servers = new Set<string>();
  const me = room.myUserId.split(":").slice(1).join(":");
  if (me) servers.add(me);
  for (const m of room.getJoinedMembers()) {
    const server = m.userId.split(":").slice(1).join(":");
    if (server) servers.add(server);
    if (servers.size >= 3) break;
  }
  const via = [...servers].map((s) => `via=${encodeURIComponent(s)}`).join("&");
  return `https://matrix.to/#/${encodeURIComponent(room.roomId)}${via ? `?${via}` : ""}`;
}
