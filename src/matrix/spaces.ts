// Matrix Spaces: rooms that group other rooms through m.space.child state.
import { EventType, KnownMembership, Preset, type MatrixClient, type Room } from "matrix-js-sdk";
import { joiningBy, type Joinable } from "./directory";

/** A child link counts while its content has a non-empty `via` list (an empty one is a removed link). */
function childIds(space: Room): string[] {
  return space.currentState
    .getStateEvents(EventType.SpaceChild)
    .filter((e) => {
      const via = e.getContent()?.via;
      return Array.isArray(via) && via.length > 0;
    })
    .map((e) => e.getStateKey())
    .filter((id): id is string => !!id);
}

function joinedSpaces(client: MatrixClient): Room[] {
  return client.getVisibleRooms().filter((r) => r.isSpaceRoom() && r.getMyMembership() === KnownMembership.Join);
}

/**
 * The joined spaces to show in the rail: those no other joined space lists
 * as a child, in the order of their `order` field (then their name), as
 * Element sorts them.
 */
export function topLevelSpaces(client: MatrixClient): Room[] {
  const spaces = joinedSpaces(client);
  const byId = new Map(spaces.map((s) => [s.roomId, s]));
  // Links between joined spaces only.
  const links = new Map(spaces.map((s) => [s.roomId, childIds(s).filter((c) => byId.has(c) && c !== s.roomId)]));

  // Group spaces that reach each other (strongly connected components,
  // Tarjan's algorithm). A space no other joined space lists is a group of
  // one. A group nothing outside it lists is a root: one of its spaces goes
  // on the rail. So spaces that only list each other (a cycle) still get a
  // place, while a space under such a cycle doesn't.
  const group = new Map<string, number>();
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let next = 0;
  let groups = 0;
  const visit = (id: string) => {
    index.set(id, next);
    low.set(id, next++);
    stack.push(id);
    onStack.add(id);
    for (const c of links.get(id)!) {
      if (!index.has(c)) {
        visit(c);
        low.set(id, Math.min(low.get(id)!, low.get(c)!));
      } else if (onStack.has(c)) {
        low.set(id, Math.min(low.get(id)!, index.get(c)!));
      }
    }
    if (low.get(id) === index.get(id)) {
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        group.set(member, groups);
      } while (member !== id);
      groups++;
    }
  };
  for (const s of spaces) if (!index.has(s.roomId)) visit(s.roomId);

  const listed = new Set<number>();
  for (const [id, children] of links) for (const c of children) if (group.get(c) !== group.get(id)) listed.add(group.get(c)!);

  // A cycle's place on the rail goes to its first member by name: never by
  // saved order, so moving it (which changes its order) never swaps it for
  // another member.
  const firstOf = new Map<number, Room>();
  for (const s of [...spaces].sort(byName)) {
    const g = group.get(s.roomId)!;
    if (!listed.has(g) && !firstOf.has(g)) firstOf.set(g, s);
  }
  return [...firstOf.values()].sort(byOrder);
}

/** Element's order: a saved order first (as strings), then by name. */
function byOrder(a: Room, b: Room): number {
  const oa = spaceOrder(a);
  const ob = spaceOrder(b);
  if (oa !== ob) return oa === undefined ? 1 : ob === undefined ? -1 : oa < ob ? -1 : 1;
  return byName(a, b);
}

function byName(a: Room, b: Room): number {
  return a.name.localeCompare(b.name) || (a.roomId < b.roomId ? -1 : a.roomId > b.roomId ? 1 : 0);
}

/** A space's place in the rail, from its room account data, where Element stores it (MSC3230). */
function spaceOrder(space: Room): string | undefined {
  const order = space.getAccountData(SPACE_ORDER)?.getContent()?.order;
  // MSC3230: printable ASCII, at most 50 characters; anything else is ignored.
  return typeof order === "string" && order.length <= 50 && /^[\x20-\x7E]*$/.test(order) ? order : undefined;
}

/**
 * Every room in a space and in its subspaces (that you've joined), not
 * counting the subspaces themselves. Cycles are followed once.
 */
export function roomsInSpace(client: MatrixClient, spaceId: string): Set<string> {
  const rooms = new Set<string>();
  const seen = new Set<string>();
  const queue = [spaceId];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const space = client.getRoom(id);
    if (!space) continue;
    for (const child of childIds(space)) {
      const room = client.getRoom(child);
      if (room?.isSpaceRoom()) {
        if (room.getMyMembership() === KnownMembership.Join) queue.push(child);
      } else {
        rooms.add(child);
      }
    }
  }
  return rooms;
}

/**
 * The rail's space that holds `spaceId`: itself if it's on the rail, else
 * the first top-level space it's in (through joined subspaces), or null.
 */
export function railSpaceFor(client: MatrixClient, spaceId: string): string | null {
  const top = topLevelSpaces(client);
  if (top.some((s) => s.roomId === spaceId)) return spaceId;
  for (const s of top) if (containsSpace(client, s.roomId, spaceId)) return s.roomId;
  return null;
}

/** Whether `inner` is a joined subspace of `outer`, at any depth. */
function containsSpace(client: MatrixClient, outer: string, inner: string): boolean {
  const seen = new Set<string>();
  const queue = [outer];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const space = client.getRoom(id);
    if (!space) continue;
    for (const child of childIds(space)) {
      if (child === inner) return true;
      const room = client.getRoom(child);
      if (room?.isSpaceRoom() && room.getMyMembership() === KnownMembership.Join) queue.push(child);
    }
  }
  return false;
}

/** The joined subspaces of a space, at any depth (cycles followed once). */
function subspacesOf(client: MatrixClient, spaceId: string): Set<string> {
  const out = new Set<string>();
  const queue = [spaceId];
  while (queue.length) {
    const id = queue.shift()!;
    const space = client.getRoom(id);
    if (!space) continue;
    for (const child of childIds(space)) {
      const room = client.getRoom(child);
      if (child === spaceId || out.has(child) || !room?.isSpaceRoom() || room.getMyMembership() !== KnownMembership.Join) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return out;
}

/**
 * What leaving a space could also leave: the rooms you're in inside it and
 * its subspaces, and those subspaces, but none that a space you'd stay in
 * also holds. Invitations stay as they are. `leaving` limits which of its
 * subspaces would go (all, if not given); any other you'd stay in, and so
 * keep its rooms.
 */
export function spaceLeavePlan(client: MatrixClient, spaceId: string, leaving?: Set<string>): { rooms: Room[]; subspaces: Room[] } {
  const all = joinedSpaces(client);
  // The spaces that would go: the space, and those of its subspaces chosen,
  // less any that a space staying holds (and so on, until none changes).
  const going = new Set([spaceId, ...[...subspacesOf(client, spaceId)].filter((id) => !leaving || leaving.has(id))]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of all) {
      if (going.has(s.roomId)) continue;
      for (const c of childIds(s)) {
        if (c !== spaceId && going.has(c)) {
          going.delete(c);
          changed = true;
        }
      }
    }
  }
  // Rooms a staying space holds stay.
  const kept = new Set<string>();
  for (const s of all) if (!going.has(s.roomId)) for (const c of childIds(s)) kept.add(c);
  const joined = (id: string) => {
    const room = client.getRoom(id);
    return room?.getMyMembership() === KnownMembership.Join ? room : null;
  };
  // The rooms the going spaces hold directly.
  const roomIds = new Set<string>();
  for (const id of going) {
    const space = client.getRoom(id);
    if (!space) continue;
    for (const c of childIds(space)) if (!client.getRoom(c)?.isSpaceRoom() && !kept.has(c)) roomIds.add(c);
  }
  const rooms = [...roomIds].map(joined).filter((r): r is Room => !!r);
  const subspaces = [...going].filter((id) => id !== spaceId).map(joined).filter((r): r is Room => !!r);
  return { rooms, subspaces };
}

/**
 * Leave a space, and first those of `confirmed` (rooms and subspaces the
 * person agreed to leave) that its plan still lists: never anything else,
 * whatever has changed since. Says which of them were left and which
 * couldn't be, and whether the space itself was left.
 */
export async function leaveSpace(
  client: MatrixClient,
  spaceId: string,
  confirmed: string[],
): Promise<{ left: string[]; failed: string[]; spaceLeft: boolean }> {
  // Planned with only the subspaces agreed to going: any other stays, and keeps its rooms.
  const { rooms, subspaces } = spaceLeavePlan(client, spaceId, new Set(confirmed));
  const still = new Set([...rooms, ...subspaces].map((r) => r.roomId));
  const ids = confirmed.filter((id) => still.has(id));
  const results = await Promise.allSettled(ids.map((id) => client.leave(id)));
  const left = ids.filter((_, i) => results[i].status === "fulfilled");
  const failed = ids.filter((_, i) => results[i].status === "rejected");
  try {
    await client.leave(spaceId);
    return { left, failed, spaceLeft: true };
  } catch {
    return { left, failed, spaceLeft: false };
  }
}

const KEY = "aether.space";

/** The space chosen last time, or null for Home. */
export function savedSpace(): string | null {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

export function saveSpace(id: string | null) {
  try {
    if (id) localStorage.setItem(KEY, id);
    else localStorage.removeItem(KEY);
  } catch {
    // Not remembered, then.
  }
}

/** A room listed in a space's directory: one you may or may not be in. */
export interface DirectoryRoom extends Joinable {
  name: string;
  topic?: string;
  members: number;
  avatarUrl?: string;
  alias?: string;
  isSpace: boolean;
}

/**
 * One page of a space's rooms and subspaces, all levels down, from the
 * server's space hierarchy: the space itself left out. `next` continues it.
 * `routes` gathers, across pages, the servers each room can be joined
 * through (a parent's link to it may have come on an earlier page): pass
 * the same map for every page.
 */
export async function spaceDirectory(
  client: MatrixClient,
  spaceId: string,
  routes: Map<string, string[]>,
  from?: string,
): Promise<{ rooms: DirectoryRoom[]; next?: string }> {
  const page = await client.getRoomHierarchy(spaceId, 50, undefined, false, from);
  for (const r of page.rooms) {
    for (const child of r.children_state ?? []) {
      const servers = (child.content as { via?: unknown }).via;
      // An empty via is a removed link: it mustn't hide a route from another parent.
      if (Array.isArray(servers) && servers.length && servers.every((v) => typeof v === "string") && !routes.has(child.state_key)) {
        routes.set(child.state_key, servers);
      }
    }
  }
  const via = routes;
  const rooms = page.rooms
    .filter((r) => r.room_id !== spaceId)
    .map((r) => ({
      roomId: r.room_id,
      name: r.name || r.canonical_alias || r.room_id,
      topic: r.topic,
      members: r.num_joined_members,
      avatarUrl: r.avatar_url,
      alias: r.canonical_alias,
      isSpace: r.room_type === "m.space",
      ...joiningBy(r.join_rule),
      // From its parent's m.space.child.
      via: via.get(r.room_id) ?? [],
    }));
  return { rooms, next: page.next_batch };
}

/** Create a space. Like Element's: only admins post in it, since it holds no conversation. */
export async function createSpace(client: MatrixClient, opts: { name: string; topic?: string; isPublic: boolean }): Promise<string> {
  const topic = opts.topic?.trim();
  const { room_id } = await client.createRoom({
    name: opts.name.trim(),
    ...(topic ? { topic } : {}),
    preset: opts.isPublic ? Preset.PublicChat : Preset.PrivateChat,
    creation_content: { type: "m.space" },
    power_level_content_override: { events_default: 100, invite: opts.isPublic ? 0 : 50 },
  });
  return room_id;
}

/** Whether you may add rooms to a space (send its m.space.child state). */
export function canAddToSpace(client: MatrixClient, space: Room): boolean {
  const me = client.getUserId();
  return !!me && space.currentState.maySendStateEvent(EventType.SpaceChild, me);
}

/** Add a room to a space, joinable through your own server. */
export async function addToSpace(client: MatrixClient, spaceId: string, roomId: string): Promise<void> {
  const domain = client.getDomain();
  // An empty via would be a removed link.
  if (!domain) throw new Error("Your server's name isn't known yet.");
  // Linked already (by another client, say): leave its link, with its
  // order and servers, as it is.
  const space = client.getRoom(spaceId);
  if (space && childIds(space).includes(roomId)) return;
  await client.sendStateEvent(spaceId, EventType.SpaceChild, { via: [domain] }, roomId);
}

/**
 * Rooms you're in that you could add to a space: not spaces, not already
 * its direct children, by name.
 */
export function addableRooms(client: MatrixClient, space: Room): Room[] {
  const children = new Set(childIds(space));
  return client
    .getVisibleRooms()
    .filter((r) => r.getMyMembership() === KnownMembership.Join && !r.isSpaceRoom() && r.roomId !== space.roomId && !children.has(r.roomId))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Whether a space links to a room directly (not through a subspace). */
export function isDirectChild(space: Room, roomId: string): boolean {
  return childIds(space).includes(roomId);
}

/** Take a room out of a space: its link's content emptied, as the spec says. */
export async function removeFromSpace(client: MatrixClient, spaceId: string, roomId: string): Promise<void> {
  await client.sendStateEvent(spaceId, EventType.SpaceChild, {}, roomId);
}

const SPACE_ORDER = "org.matrix.msc3230.space_order";

declare module "matrix-js-sdk/lib/@types/event" {
  interface RoomAccountDataEvents {
    [SPACE_ORDER]: { order: string };
  }
}
const LOWEST = 0x20;
const HIGHEST = 0x7e;
const MAX_ORDER = 50;

/**
 * The shortest order string sorting strictly between `lo` and `hi` (either
 * may be missing: no bound), in MSC3230's alphabet (printable ASCII, at most
 * 50 characters), as near the middle of the gap as it can be; null if
 * there's none.
 *
 * Any string between them is, or begins with, some prefix of `lo` followed
 * by one character above `lo`'s next (or any, where `lo` has ended) that
 * keeps it below `hi`. So trying each prefix of `lo`, shortest first, finds
 * one whenever there is one.
 */
export function orderBetween(lo: string | undefined, hi: string | undefined): string | null {
  const low = lo ?? "";
  for (let i = 0; i < MAX_ORDER && i <= low.length; i++) {
    const prefix = low.slice(0, i);
    const min = i < low.length ? low.charCodeAt(i) + 1 : LOWEST;
    let max = HIGHEST;
    if (hi !== undefined) {
      const head = hi.slice(0, i);
      // Past `hi` already, or equal to all of it: nothing longer is below it.
      if (prefix > head || (prefix === head && i >= hi.length)) continue;
      if (prefix === head) {
        // Up to `hi`'s next character: equal to it is fine only if `hi` goes on (a proper prefix is below it).
        max = i + 1 < hi.length ? hi.charCodeAt(i) : hi.charCodeAt(i) - 1;
      }
    }
    if (min <= max) return prefix + String.fromCharCode((min + max) >> 1);
  }
  return null;
}

/** Orders spread evenly over the alphabet, for `n` spaces in a row. */
export function spreadOrders(n: number): string[] {
  const base = HIGHEST - LOWEST + 1;
  // Wide enough that every space gets an order of its own.
  let width = 1;
  while (base ** width <= n) width++;
  const span = base ** width;
  return Array.from({ length: n }, (_, i) => {
    let v = Math.floor(((i + 1) * span) / (n + 1));
    let out = "";
    for (let k = 0; k < width; k++) {
      out = String.fromCharCode(LOWEST + (v % base)) + out;
      v = Math.floor(v / base);
    }
    return out;
  });
}

/**
 * Move a space on the rail from `from` to `to` (indexes in `rail`, as
 * shown), saving its order where Element does. If it doesn't fit between
 * its new neighbours (they've no order, or no room), every space on the
 * rail is given an order afresh.
 */
export async function moveSpace(client: MatrixClient, rail: Room[], from: number, to: number): Promise<void> {
  if (from === to || !rail[from] || to < 0 || to >= rail.length) return;
  const next = [...rail];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  const before = next[to - 1];
  const after = next[to + 1];
  const lo = before ? spaceOrder(before) : undefined;
  const hi = after ? spaceOrder(after) : undefined;
  // Neighbours without an order sort after all those with one, so they can't be gone between.
  const fits = (!before || lo !== undefined) && (!after || hi !== undefined);
  const order = fits ? orderBetween(lo, hi) : null;
  if (order !== null) {
    await client.setRoomAccountData(moved.roomId, SPACE_ORDER, { order });
    return;
  }
  const orders = spreadOrders(next.length);
  for (const [i, space] of next.entries()) {
    if (spaceOrder(space) !== orders[i]) await client.setRoomAccountData(space.roomId, SPACE_ORDER, { order: orders[i] });
  }
}

