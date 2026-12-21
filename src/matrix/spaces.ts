// Matrix Spaces: rooms that group other rooms through m.space.child state.
import { EventType, KnownMembership, type MatrixClient, type Room } from "matrix-js-sdk";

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
