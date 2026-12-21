// Matrix Spaces: rooms that group other rooms through m.space.child state.
import { EventType, KnownMembership, Preset, type MatrixClient, type Room } from "matrix-js-sdk";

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

  const firstOf = new Map<number, Room>();
  for (const s of [...spaces].sort(byOrder)) {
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
  return a.name.localeCompare(b.name) || (a.roomId < b.roomId ? -1 : 1);
}

/** A space's place in the rail, from its room account data, where Element stores it (MSC3230). */
function spaceOrder(space: Room): string | undefined {
  const order = space.getAccountData("org.matrix.msc3230.space_order")?.getContent()?.order;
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
export interface DirectoryRoom {
  roomId: string;
  name: string;
  topic?: string;
  members: number;
  avatarUrl?: string;
  alias?: string;
  isSpace: boolean;
  /** Servers to join it through, from its parent's m.space.child. */
  via: string[];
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

