import { KnownMembership, type MatrixClient, type Room } from "matrix-js-sdk";
import { roomDisplayName } from "./roomName";

export interface SwitcherEntry {
  room: Room;
  name: string;
  /** Its address, if it has one, to show beside the name. */
  alias: string | null;
  /** In a 1:1, the other person's Matrix ID, so they can be found by it. */
  person: string | null;
}

/** The other person in a conversation of two (or fewer), if there is one. */
function personIn(room: Room): string | null {
  if (room.getInvitedAndJoinedMemberCount() > 2) return null;
  const id = room.guessDMUserId();
  return id && id.startsWith("@") && id !== room.myUserId ? id : null;
}

/** The rooms and people you can switch to: joined or invited, not spaces, most recently active first. */
export function switcherEntries(client: MatrixClient): SwitcherEntry[] {
  return client
    .getVisibleRooms()
    .filter((r) => {
      const m = r.getMyMembership();
      return (m === KnownMembership.Join || m === KnownMembership.Invite) && !r.isSpaceRoom();
    })
    .sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp())
    .map((room) => ({ room, name: roomDisplayName(client, room), alias: room.getCanonicalAlias(), person: personIn(room) }));
}

/**
 * The entries matching what was typed, best first: names that start with
 * it, then names with a word that does, then names that contain it, then
 * addresses or IDs that contain it. Recency breaks ties (the list's order).
 * Nothing typed: every entry, most recent first.
 */
export function matchEntries(entries: SwitcherEntry[], query: string): SwitcherEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return entries;
  const rank = (e: SwitcherEntry): number => {
    const name = e.name.toLowerCase();
    if (name.startsWith(q)) return 0;
    if (name.split(/[\s\-_.,:;()[\]]+/).some((w) => w.startsWith(q))) return 1;
    if (name.includes(q)) return 2;
    const others = [e.alias, ...e.room.getAltAliases(), e.person, e.room.roomId].filter((s): s is string => !!s);
    return others.some((s) => s.toLowerCase().includes(q)) ? 3 : -1;
  };
  return entries
    .map((e, i) => ({ e, i, r: rank(e) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.e);
}
