import { useSyncExternalStore } from "react";
import type { MatrixClient, Room } from "matrix-js-sdk";

/**
 * Room names for 1:1s whose other member isn't loaded yet. With lazily
 * loaded members the SDK names such a room by the person's Matrix ID; this
 * looks up their display name (their member event if it's loaded, else
 * their profile) and remembers it.
 */
const names = new Map<string, string | null>();
const pending = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;

const USER_ID = /^@[^\s:]+:\S+$/;

function changed() {
  version++;
  for (const l of listeners) l();
}

function lookUp(client: MatrixClient, userId: string) {
  if (names.has(userId) || pending.has(userId)) return;
  pending.add(userId);
  client.getProfileInfo(userId, "displayname").then(
    (p) => {
      const name = typeof p.displayname === "string" && p.displayname.trim() ? p.displayname.trim() : null;
      names.set(userId, name);
      pending.delete(userId);
      changed();
    },
    () => {
      // Not found or not allowed: keep the ID, and don't ask again this session.
      names.set(userId, null);
      pending.delete(userId);
    },
  );
}

/** The room's name, with a person's display name in place of their Matrix ID. */
export function roomDisplayName(client: MatrixClient, room: Room): string {
  const name = room.name;
  if (!USER_ID.test(name)) return name;
  const member = room.getMember(name);
  const fromMember = member?.rawDisplayName;
  if (fromMember && fromMember !== name) return fromMember;
  const known = names.get(name);
  if (known) return known;
  lookUp(client, name);
  return name;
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

/** For tests. */
export function resetRoomNames() {
  names.clear();
  pending.clear();
  changed();
}
