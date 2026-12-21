import { PushRuleActionName, PushRuleKind, type IPushRule, type MatrixClient, type Room } from "matrix-js-sdk";

export const FAVORITE = "m.favourite";
export const LOW_PRIORITY = "m.lowpriority";

export function hasTag(room: Room, tag: string): boolean {
  return tag in (room.tags ?? {});
}

// Section changes run one at a time per room, so quick successive picks
// can't interleave and leave both tags.
const sectionQueue = new Map<string, Promise<unknown>>();

function notFound(err: unknown): boolean {
  const e = err as { httpStatus?: number; errcode?: string };
  return e?.httpStatus === 404 || e?.errcode === "M_NOT_FOUND";
}

/** Remove a tag; one that's already gone counts as removed. */
async function untag(client: MatrixClient, roomId: string, tag: string): Promise<void> {
  try {
    await client.deleteRoomTag(roomId, tag);
  } catch (err) {
    if (!notFound(err)) throw err;
  }
}

/**
 * Favorite or low priority, or neither: a room is in one section, so
 * turning one on turns the other off. The other tag is removed first, so a
 * failure can't leave both. Each change reads the room's tags from the
 * server when its turn comes (the synced ones may not show an earlier
 * change yet) and removes only tags the room has, so the last change wins.
 */
export function setSection(client: MatrixClient, room: Room, tag: typeof FAVORITE | typeof LOW_PRIORITY, on: boolean): Promise<void> {
  const id = room.roomId;
  const run = async () => {
    const tags = (await client.getRoomTags(id)).tags ?? {};
    if (!on) {
      if (tag in tags) await untag(client, id, tag);
      return;
    }
    const other = tag === FAVORITE ? LOW_PRIORITY : FAVORITE;
    if (other in tags) await untag(client, id, other);
    if (!(tag in tags)) await client.setRoomTag(id, tag, {});
  };
  const next = (sectionQueue.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
  sectionQueue.set(id, next);
  void next.finally(() => sectionQueue.get(id) === next && sectionQueue.delete(id)).catch(() => {});
  return next;
}

function roomRule(client: MatrixClient, room: Room): IPushRule | undefined {
  try {
    return client.getRoomPushRule("global", room.roomId);
  } catch {
    return undefined; // Push rules not loaded yet.
  }
}

/** A room rule that's on and doesn't notify: only mentions and keywords (override rules) notify. */
function isQuiet(rule: IPushRule | undefined): boolean {
  return !!rule && rule.enabled !== false && !rule.actions.includes(PushRuleActionName.Notify);
}

/** Whether the room notifies only for mentions and keywords. */
export function mentionsOnly(client: MatrixClient, room: Room): boolean {
  return isQuiet(roomRule(client, room));
}

/**
 * Notify for mentions only (an enabled room rule with no actions), or for
 * everything again (no quiet room rule). Handles rules in any state, not
 * only the ones Aether makes.
 */
export async function setMentionsOnly(client: MatrixClient, room: Room, on: boolean): Promise<void> {
  const rule = roomRule(client, room);
  const id = room.roomId;
  if (!on) {
    if (isQuiet(rule)) await client.deletePushRule("global", PushRuleKind.RoomSpecific, id);
    return;
  }
  if (!rule) {
    await client.addPushRule("global", PushRuleKind.RoomSpecific, id, { actions: [] });
    return;
  }
  if (rule.actions.length) await client.setPushRuleActions("global", PushRuleKind.RoomSpecific, id, []);
  if (rule.enabled === false) await client.setPushRuleEnabled("global", PushRuleKind.RoomSpecific, id, true);
}

/** Mark everything in the room read, up to its newest event. */
export async function markRead(client: MatrixClient, room: Room): Promise<void> {
  const events = room.getLiveTimeline().getEvents();
  const newest = [...events].reverse().find((e) => e.getId() && !e.getId()!.startsWith("~"));
  if (newest) await client.sendReadReceipt(newest);
}

/**
 * A matrix.to link to the room, or to a message in it: by the room's alias
 * if it has one, else its id with servers to join through.
 */
export function roomLink(room: Room, eventId?: string): string {
  const event = eventId ? `/${encodeURIComponent(eventId)}` : "";
  const alias = room.getCanonicalAlias();
  if (alias) return `https://matrix.to/#/${encodeURIComponent(alias)}${event}`;
  const servers = new Set<string>();
  const me = room.myUserId.split(":").slice(1).join(":");
  if (me) servers.add(me);
  for (const m of room.getJoinedMembers()) {
    const server = m.userId.split(":").slice(1).join(":");
    if (server) servers.add(server);
    if (servers.size >= 3) break;
  }
  const via = [...servers].map((s) => `via=${encodeURIComponent(s)}`).join("&");
  return `https://matrix.to/#/${encodeURIComponent(room.roomId)}${event}${via ? `?${via}` : ""}`;
}
