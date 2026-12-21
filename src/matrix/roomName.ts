import { useSyncExternalStore } from "react";
import { EventType, type MatrixClient, type Room } from "matrix-js-sdk";

/**
 * Room names for 1:1s whose other member isn't loaded yet. With lazily
 * loaded members the SDK names such a room by the person's Matrix ID; this
 * looks up their display name (their member event if it's loaded, else
 * their profile) and remembers it, per signed-in client.
 */
interface Cache {
  names: Map<string, string | null>;
  pending: Map<string, Promise<string | null>>;
}
const caches = new WeakMap<MatrixClient, Cache>();
const listeners = new Set<() => void>();
let version = 0;

function cacheFor(client: MatrixClient): Cache {
  let c = caches.get(client);
  if (!c) caches.set(client, (c = { names: new Map(), pending: new Map() }));
  return c;
}

function changed() {
  version++;
  for (const l of listeners) l();
}

function lookUp(client: MatrixClient, userId: string): Promise<string | null> {
  const cache = cacheFor(client);
  if (cache.names.has(userId)) return Promise.resolve(cache.names.get(userId) ?? null);
  let p = cache.pending.get(userId);
  if (!p) {
    p = client.getProfileInfo(userId, "displayname").then(
      (profile) => (typeof profile.displayname === "string" && profile.displayname.trim() ? profile.displayname.trim() : null),
      // Not found or not allowed: keep the ID, and don't ask again this session.
      () => null,
    );
    const done = p.then((name) => {
      cache.names.set(userId, name);
      cache.pending.delete(userId);
      if (name) changed();
      return name;
    });
    cache.pending.set(userId, done);
    p = done;
  }
  return p;
}

/**
 * The other person in a 1:1 whose name the SDK made from their Matrix ID,
 * if this room is one: no name or alias of its own, two people, and the ID
 * is the other person's (by the server's summary or the invite). A room
 * merely titled with someone's ID doesn't count.
 */
function fallbackPerson(room: Room): string | null {
  const name = room.name;
  if (!/^@[^\s:]+:\S+$/.test(name) || name === room.myUserId) return null;
  const explicit = room.currentState.getStateEvents(EventType.RoomName, "")?.getContent()?.name;
  if (typeof explicit === "string" && explicit.trim()) return null;
  if (room.getCanonicalAlias()) return null;
  if (room.getInvitedAndJoinedMemberCount() > 2) return null;
  return room.guessDMUserId() === name ? name : null;
}

/** The room's name, with the other person's display name in place of their Matrix ID. */
export function roomDisplayName(client: MatrixClient, room: Room): string {
  const person = fallbackPerson(room);
  if (!person) return room.name;
  const fromMember = room.getMember(person)?.rawDisplayName;
  if (fromMember && fromMember !== person) return fromMember;
  const cache = cacheFor(client);
  const known = cache.names.get(person);
  if (known) return known;
  if (!cache.names.has(person)) void lookUp(client, person);
  return room.name;
}

/**
 * Like roomDisplayName, for text that can't change once shown: the name
 * now, or, while the 1:1's person is still being looked up, a promise of
 * it that waits at most `waitMs`.
 */
export function settledRoomName(client: MatrixClient, room: Room, waitMs = 1500): string | Promise<string> {
  const person = fallbackPerson(room);
  if (!person) return room.name;
  const fromMember = room.getMember(person)?.rawDisplayName;
  if ((fromMember && fromMember !== person) || cacheFor(client).names.has(person)) return roomDisplayName(client, room);
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([lookUp(client, person), new Promise((ok) => (timer = setTimeout(ok, waitMs)))]).then(() => {
    clearTimeout(timer);
    return roomDisplayName(client, room);
  });
}

/** Re-render when a looked-up name arrives. */
export function useRoomNames(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
  );
}
