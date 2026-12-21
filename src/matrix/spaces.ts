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
  const spaces = joinedSpaces(client).sort((a, b) => {
    const oa = spaceOrder(a);
    const ob = spaceOrder(b);
    if (oa !== ob) return oa === undefined ? 1 : ob === undefined ? -1 : oa < ob ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  const joined = new Map(spaces.map((s) => [s.roomId, s]));
  const nested = new Set(spaces.flatMap(childIds));
  const top = spaces.filter((s) => !nested.has(s.roomId));
  // Spaces that list each other (a cycle) are all nested: the first of
  // those not reachable from the rail goes on it too, so none is lost.
  const reached = new Set<string>();
  const reach = (id: string) => {
    if (reached.has(id)) return;
    reached.add(id);
    const space = joined.get(id);
    if (space) childIds(space).forEach(reach);
  };
  top.forEach((s) => reach(s.roomId));
  for (const s of spaces) {
    if (reached.has(s.roomId)) continue;
    top.push(s);
    reach(s.roomId);
  }
  return top;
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
