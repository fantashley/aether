import { ConditionKind, EventType, Method, PushRuleActionName, PushRuleKind, ReceiptType, type IPushRule, type IPushRules, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";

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

/** The room's own rule: there can be only one, named after it. */
const roomRule = (rules: IPushRules | undefined, id: string) => rules?.global?.room?.find((rule) => rule.rule_id === id);

/** A room rule that's on and doesn't notify: only mentions and keywords (override rules) notify. */
function isQuiet(rule: IPushRule | undefined): boolean {
  return !!rule && rule.enabled !== false && !rule.actions.includes(PushRuleActionName.Notify);
}

/** Rules that go before all others and silence just this room: another app's "mute". */
function muteRules(rules: IPushRules | undefined, id: string): IPushRule[] {
  return (rules?.global?.override ?? []).filter((rule) => {
    const [only, ...more] = rule.conditions ?? [];
    if (!isQuiet(rule) || more.length) return false;
    return (
      (only?.kind === ConditionKind.EventMatch && only.key === "room_id" && only.pattern === id) ||
      (only?.kind === ConditionKind.EventPropertyIs && only.key === "room_id" && only.value === id)
    );
  });
}

export type RoomNotify = "all" | "mentions" | "nothing";

function notifyBy(rules: IPushRules | undefined, id: string): RoomNotify {
  if (muteRules(rules, id).length) return "nothing";
  return isQuiet(roomRule(rules, id)) ? "mentions" : "all";
}

/** What the room's own rules have it notify about. ("nothing" is only ever chosen in another app.) */
export const roomNotify = (client: MatrixClient, room: Room): RoomNotify => notifyBy(client.pushRules, room.roomId);

const notifyQueue = new Map<string, Promise<unknown>>();

/**
 * Notify for mentions only (an enabled room rule with no actions), or for
 * everything again (no quiet room rule). Handles rules in any state, not
 * only the ones Aether makes. As for sections, changes run one at a time per
 * room and each reads the rules from the server first, so the last one wins.
 */
export function setRoomNotify(client: MatrixClient, room: Room, to: "all" | "mentions"): Promise<void> {
  const id = room.roomId;
  const run = async () => {
    // Not client.getPushRules, which keeps what it gets: it could be older than what sync brought meanwhile.
    const rules = await client.http.authedRequest<IPushRules>(Method.Get, "/pushrules/");
    if (notifyBy(rules, id) === to) return;
    const rule = roomRule(rules, id);
    if (to === "all") {
      if (isQuiet(rule)) await client.deletePushRule("global", PushRuleKind.RoomSpecific, id);
    } else if (!rule) {
      await client.addPushRule("global", PushRuleKind.RoomSpecific, id, { actions: [] });
    } else if (!isQuiet(rule)) {
      if (rule.actions.length) await client.setPushRuleActions("global", PushRuleKind.RoomSpecific, id, []);
      if (rule.enabled === false) await client.setPushRuleEnabled("global", PushRuleKind.RoomSpecific, id, true);
    }
    // Last, so that it stays muted until the rest is in place.
    for (const mute of muteRules(rules, id)) await client.deletePushRule("global", PushRuleKind.Override, mute.rule_id);
  };
  const next = (notifyQueue.get(id) ?? Promise.resolve()).catch(() => {}).then(run);
  notifyQueue.set(id, next);
  void next.finally(() => notifyQueue.get(id) === next && notifyQueue.delete(id)).catch(() => {});
  return next;
}

/**
 * Mark the whole room read, its threads included: an unthreaded receipt
 * (which reads everything up to it, in every thread) at the newest message
 * anywhere in the room: the room's own timeline, or a thread's latest reply.
 * Marked as unread, it no longer is.
 */
export async function markRead(client: MatrixClient, room: Room): Promise<void> {
  const confirmed = (e: MatrixEvent | null | undefined): e is MatrixEvent => !!e && !!e.getId() && !e.getId()!.startsWith("~") && !e.status;
  const candidates = [...room.getLiveTimeline().getEvents()].reverse().filter(confirmed).slice(0, 1);
  for (const thread of room.getThreads()) {
    const last = [...thread.events].reverse().find(confirmed) ?? (confirmed(thread.replyToEvent) ? thread.replyToEvent : undefined);
    if (last) candidates.push(last);
  }
  const newest = candidates.reduce<MatrixEvent | undefined>((a, e) => (!a || e.getTs() > a.getTs() ? e : a), undefined);
  await Promise.all([newest && client.sendReadReceipt(newest, ReceiptType.Read, true), isMarkedUnread(room) && setMarkedUnread(client, room, false)]);
}

/** What apps used before `m.marked_unread` was in the spec; some still do. */
const OLD_MARKED_UNREAD = "com.famedly.marked_unread" as EventType.MarkedUnread;

/** Whether you've marked the room as unread, here or in another app. */
export function isMarkedUnread(room: Room): boolean {
  return hasMark(room, EventType.MarkedUnread) || hasMark(room, OLD_MARKED_UNREAD);
}
const hasMark = (room: Room, type: EventType.MarkedUnread) => room.getAccountData(type)?.getContent().unread === true;

/** Mark the room as unread (it stands out in the list until it's opened), or not. */
export async function setMarkedUnread(client: MatrixClient, room: Room, unread: boolean): Promise<void> {
  // Not marked: in neither form. (Should one fail, that one still marks it, to be cleared next time.)
  const old = !unread && hasMark(room, OLD_MARKED_UNREAD);
  if (old) await client.setRoomAccountData(room.roomId, OLD_MARKED_UNREAD, { unread });
  if (!old || hasMark(room, EventType.MarkedUnread)) await client.setRoomAccountData(room.roomId, EventType.MarkedUnread, { unread });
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

// Orders being saved, by room: they count as the room's order (for showing
// it, and for planning the next move), so moves made in quick succession
// build on each other. One is held while any of the room's writes are in
// flight, since a synced value may be an earlier write's, even one that
// matches. Once the last is done, it's cleared when a sync after that shows
// it (the SDK replaces room.tags with each tag event, so a new object is a
// new sync; the snapshot from when it finished may predate the writes), or,
// if sync shows something else (a change made elsewhere), after a grace
// period. A failed save drops it if it was the latest.
interface Pending {
  order: number;
  inFlight: number;
  /** Counts writes, so a timer can tell its write is still the latest. */
  gen: number;
  /** The room's tags when its last write finished: only a later snapshot can confirm it. */
  seen?: object;
}
const pendingOrder = new Map<string, Pending>();
export const PENDING_ORDER_GRACE_MS = 10_000;
const orderListeners = new Set<() => void>();
let orderVersion = 0;
function orderChanged() {
  orderVersion++;
  for (const l of orderListeners) l();
}
/** For re-rendering when a pending order is added or dropped. */
export function subscribeFavoriteOrder(listener: () => void): () => void {
  orderListeners.add(listener);
  return () => orderListeners.delete(listener);
}
export function favoriteOrderVersion(): number {
  return orderVersion;
}
function addPending(roomId: string, order: number): Pending {
  const p = pendingOrder.get(roomId) ?? { order, inFlight: 0, gen: 0 };
  p.order = order;
  p.inFlight++;
  p.gen++;
  p.seen = undefined;
  pendingOrder.set(roomId, p);
  return p;
}
function writeDone(room: Room, p: Pending, gen: number, ok: boolean) {
  const roomId = room.roomId;
  if (pendingOrder.get(roomId) !== p) return;
  p.inFlight--;
  if (p.gen !== gen) return; // A newer write will settle it.
  p.seen = room.tags ?? {};
  if (!ok) {
    pendingOrder.delete(roomId);
    orderChanged();
    return;
  }
  setTimeout(() => {
    if (pendingOrder.get(roomId) !== p || p.gen !== gen || p.inFlight) return;
    pendingOrder.delete(roomId);
    orderChanged();
  }, PENDING_ORDER_GRACE_MS);
}
/** For tests. */
export function clearPendingFavoriteOrders() {
  pendingOrder.clear();
}

/** A favorite's place in your own order (the tag's `order`, 0 to 1, or one being saved), if it has one. */
export function favoriteOrder(room: Room): number | undefined {
  const tagged = (room.tags?.[FAVORITE] as { order?: unknown } | undefined)?.order;
  const synced = typeof tagged === "number" && Number.isFinite(tagged) ? tagged : undefined;
  const pending = pendingOrder.get(room.roomId);
  if (!pending) return synced;
  if (!pending.inFlight && pending.seen && room.tags !== pending.seen && synced === pending.order) {
    pendingOrder.delete(room.roomId); // Synced: no longer needed.
    return synced;
  }
  return pending.order;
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

/**
 * Every favorite in its new order, after `moved` goes to position `to`
 * among those `shown` (some favorites may be hidden, as in a space). The
 * rooms shown fill, in the order they're now shown, the places they hold
 * among `all` (every favorite, in your order), so hidden ones keep theirs.
 */
export function arrangeFavorites<T extends { roomId: string }>(all: T[], shown: T[], moved: string, to: number): T[] {
  const room = shown.find((r) => r.roomId === moved);
  if (!room) return all;
  const nowShown = shown.filter((r) => r.roomId !== moved);
  nowShown.splice(Math.max(0, Math.min(to, nowShown.length)), 0, room);
  const isShown = new Set(shown.map((r) => r.roomId));
  // (Any shown room missing from `all` goes at the end.)
  const places = all.map((r, i) => (isShown.has(r.roomId) ? i : -1)).filter((i) => i >= 0);
  const out: T[] = [];
  let next = 0;
  let k = 0;
  for (let i = 0; i < all.length; i++) {
    if (places[k] === i) {
      out.push(nowShown[next++]);
      k++;
    } else out.push(all[i]);
  }
  out.push(...nowShown.slice(next));
  return out;
}

/**
 * Move favorite `moved` to position `to` among those `shown`, given `all`
 * favorites in your order, and save it. The new orders count at once, so
 * the next move builds on this one even before sync shows it.
 */
export async function moveFavorite(client: MatrixClient, all: Room[], shown: Room[], moved: string, to: number): Promise<void> {
  const arranged = arrangeFavorites(all, shown, moved, to);
  const plan = planFavoriteOrder(arranged.map((r) => ({ id: r.roomId, order: favoriteOrder(r) })), moved);
  const byId = new Map(arranged.map((r) => [r.roomId, r]));
  const saves = [...plan].map(([id, order]) => {
    const p = addPending(id, order);
    const gen = p.gen;
    const room = byId.get(id)!;
    return setFavoriteOrder(client, id, order).then(
      () => writeDone(room, p, gen, true),
      (err) => {
        writeDone(room, p, gen, false);
        throw err;
      },
    );
  });
  if (plan.size) orderChanged();
  await Promise.all(saves);
}
