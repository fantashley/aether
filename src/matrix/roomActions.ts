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

/** A favorite's place in your own order (the tag's `order`, 0 to 1), if it has one. */
export function favoriteOrder(room: Room): number | undefined {
  const order = (room.tags?.[FAVORITE] as { order?: unknown } | undefined)?.order;
  return typeof order === "number" && Number.isFinite(order) ? order : undefined;
}

/** Favorites in your own order: by `order`, then those without one, as they were. */
export function byFavoriteOrder<T>(items: T[], orderOf: (item: T) => number | undefined): T[] {
  return items
    .map((item, i) => ({ item, i, order: orderOf(item) }))
    .sort((a, b) => {
      if (a.order === undefined || b.order === undefined) return a.order === undefined ? (b.order === undefined ? a.i - b.i : 1) : -1;
      return a.order - b.order || a.i - b.i;
    })
    .map((e) => e.item);
}

/** Closer than this, two orders are too near to put another between. */
const MIN_GAP = 1e-6;

/**
 * The `order` values to save so that `arranged` (favorites in their new
 * order, each with its current `order`) sorts that way. If the moved room
 * fits between its new neighbors, only it changes; otherwise every room is
 * spaced out evenly, and only those whose value changes are returned.
 */
export function planFavoriteOrder(arranged: { id: string; order?: number }[], moved: string): Map<string, number> {
  const i = arranged.findIndex((r) => r.id === moved);
  const others = arranged.filter((r) => r.id !== moved);
  // The rest already in a strict order, so one change is enough?
  const ordered = others.every((r, k) => r.order !== undefined && r.order > 0 && r.order < 1 && (k === 0 || r.order > others[k - 1].order!));
  if (i >= 0 && ordered) {
    const lo = i > 0 ? arranged[i - 1].order! : 0;
    const hi = i < arranged.length - 1 ? arranged[i + 1].order! : 1;
    if (hi - lo > 2 * MIN_GAP) return new Map([[moved, (lo + hi) / 2]]);
  }
  const plan = new Map<string, number>();
  arranged.forEach((r, k) => {
    const order = (k + 1) / (arranged.length + 1);
    if (r.order !== order) plan.set(r.id, order);
  });
  return plan;
}

/**
 * Save a favorite's place in your own order. Queued with the room's section
 * changes, and skipped if the room is no longer a favorite by its turn.
 */
export function setFavoriteOrder(client: MatrixClient, roomId: string, order: number): Promise<void> {
  const run = async () => {
    const tags = (await client.getRoomTags(roomId)).tags ?? {};
    if (!(FAVORITE in tags)) return;
    await client.setRoomTag(roomId, FAVORITE, { ...tags[FAVORITE], order });
  };
  const next = (sectionQueue.get(roomId) ?? Promise.resolve()).catch(() => {}).then(run);
  sectionQueue.set(roomId, next);
  void next.finally(() => sectionQueue.get(roomId) === next && sectionQueue.delete(roomId)).catch(() => {});
  return next;
}

/** Move favorite `moved` to position `to` among `rooms` (favorites as shown in your order), and save it. */
export async function moveFavorite(client: MatrixClient, rooms: Room[], moved: string, to: number): Promise<void> {
  const arranged = rooms.filter((r) => r.roomId !== moved);
  const room = rooms.find((r) => r.roomId === moved);
  if (!room) return;
  arranged.splice(Math.max(0, Math.min(to, arranged.length)), 0, room);
  const plan = planFavoriteOrder(arranged.map((r) => ({ id: r.roomId, order: favoriteOrder(r) })), moved);
  await Promise.all([...plan].map(([id, order]) => setFavoriteOrder(client, id, order)));
}
