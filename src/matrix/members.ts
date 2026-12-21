import {
  KnownMembership,
  RoomMemberEvent,
  RoomStateEvent,
  type MatrixClient,
  type Room,
  type RoomMember,
} from "matrix-js-sdk";
import { useEffect, useState } from "react";
import { checkUserExists, parseUserId, StartError } from "./rooms";

export interface Member {
  userId: string;
  name: string;
  avatar: string | null;
  /** "Admin" (power 100+), "Moderator" (50+), or null. */
  role: string | null;
  powerLevel: number;
}

function roleOf(level: number): string | null {
  return level >= 100 ? "Admin" : level >= 50 ? "Moderator" : null;
}

function toMember(m: RoomMember): Member {
  return {
    userId: m.userId,
    name: m.name || m.userId,
    avatar: m.getMxcAvatarUrl() ?? null,
    role: roleOf(m.powerLevel),
    powerLevel: m.powerLevel,
  };
}

// Higher power first, then by name (case- and accent-insensitive), then ID.
const collator = new Intl.Collator(undefined, { sensitivity: "base" });
function byRank(a: Member, b: Member): number {
  return b.powerLevel - a.powerLevel || collator.compare(a.name, b.name) || a.userId.localeCompare(b.userId);
}

/** The room's joined and invited members, highest power first. */
export function memberGroups(room: Room): { joined: Member[]; invited: Member[] } {
  return {
    joined: room.getMembersWithMembership(KnownMembership.Join).map(toMember).sort(byRank),
    invited: room.getMembersWithMembership(KnownMembership.Invite).map(toMember).sort(byRank),
  };
}

export type MembersState =
  | { status: "loading" }
  | { status: "failed"; retry(): void }
  | { status: "ready"; joined: Member[]; invited: Member[] };

/**
 * The room's members, loading the full list first (members are loaded
 * lazily), and kept up to date as people join, leave, are invited or change
 * their name, avatar or power.
 */
export function useMembers(client: MatrixClient, room: Room): MembersState {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<MembersState>({ status: "loading" });

  useEffect(() => {
    let live = true;
    // Changes are acted on only once this load is done (the SDK announces
    // each downloaded member, one by one, while loading), and a burst of
    // them (one sync's worth) rebuilds the list once.
    let loaded = false;
    let pending: ReturnType<typeof setTimeout> | null = null;
    setState({ status: "loading" });
    const refresh = () => {
      if (live) setState({ status: "ready", ...memberGroups(room) });
    };
    const changed = () => {
      if (!loaded || pending !== null) return;
      pending = setTimeout(() => {
        pending = null;
        refresh();
      }, 0);
    };
    room.loadMembersIfNeeded().then(
      () => {
        loaded = true;
        refresh();
      },
      () => {
        if (live) setState({ status: "failed", retry: () => setAttempt((n) => n + 1) });
      },
    );
    const onMembers = (_e: unknown, state: { roomId: string }) => {
      if (state.roomId === room.roomId) changed();
    };
    const onMember = (_e: unknown, member: RoomMember) => {
      if (member.roomId === room.roomId) changed();
    };
    client.on(RoomStateEvent.Members, onMembers);
    client.on(RoomMemberEvent.Name, onMember);
    client.on(RoomMemberEvent.PowerLevel, onMember);
    return () => {
      live = false;
      if (pending !== null) clearTimeout(pending);
      client.off(RoomStateEvent.Members, onMembers);
      client.off(RoomMemberEvent.Name, onMember);
      client.off(RoomMemberEvent.PowerLevel, onMember);
    };
  }, [client, room, attempt]);

  return state;
}

/**
 * Invite someone to the room by user ID or matrix.to link. Refuses (with a
 * StartError) what isn't a user ID, someone already in or invited, someone
 * banned (they must be unbanned first), and an account that doesn't exist,
 * all before asking the server.
 */
export async function inviteToRoom(client: MatrixClient, room: Room, input: string): Promise<string> {
  const userId = parseUserId(input);
  if (!userId) throw new StartError("That isn't a Matrix ID (like @name:server).");
  const me = client.getUserId();
  if (!me || !room.canInvite(me)) throw new StartError("You can't invite people to this room.");
  await room.loadMembersIfNeeded();
  const membership = room.getMember(userId)?.membership;
  if (membership === KnownMembership.Join) throw new StartError(`${userId} is already here.`);
  if (membership === KnownMembership.Invite) throw new StartError(`${userId} is already invited.`);
  if (membership === KnownMembership.Ban) throw new StartError(`${userId} is banned from this room.`);
  await checkUserExists(client, userId);
  await client.invite(room.roomId, userId);
  return userId;
}
