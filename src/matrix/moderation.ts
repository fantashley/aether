// What you may do to someone in a room, by the room's power levels.
import { EventType, KnownMembership, type Room } from "matrix-js-sdk";

interface Levels {
  users: Record<string, number>;
  usersDefault: number;
  kick: number;
  ban: number;
  /** To change power levels. */
  powerLevels: number;
}

const num = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);

function levels(room: Room): Levels {
  const c = (room.currentState.getStateEvents(EventType.RoomPowerLevels, "")?.getContent() ?? {}) as Record<string, unknown>;
  const stateDefault = num(c.state_default, 50);
  const events = (c.events ?? {}) as Record<string, unknown>;
  return {
    users: (c.users ?? {}) as Record<string, number>,
    usersDefault: num(c.users_default, 0),
    kick: num(c.kick, 50),
    ban: num(c.ban, 50),
    powerLevels: num(events[EventType.RoomPowerLevels], stateDefault),
  };
}

// Room versions before creators ranked above every level (room version 12).
const LEGACY_VERSIONS = new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11"]);

/** Whether `userId` created the room, in a version where creators rank above any level. */
function isPrivilegedCreator(room: Room, userId: string): boolean {
  const create = room.currentState.getStateEvents(EventType.RoomCreate, "");
  if (!create) return false;
  const content = create.getContent() as { room_version?: unknown; additional_creators?: unknown };
  const version = typeof content.room_version === "string" ? content.room_version : "1";
  if (LEGACY_VERSIONS.has(version)) return false;
  const extra = Array.isArray(content.additional_creators) ? content.additional_creators : [];
  return create.getSender() === userId || extra.includes(userId);
}

/**
 * Someone's power level here. Room creators, in newer rooms, rank above
 * any number, loaded or not; otherwise the SDK's member knows it, and for
 * someone it hasn't loaded, the power levels say.
 */
export function levelOf(room: Room, userId: string): number {
  if (isPrivilegedCreator(room, userId)) return Infinity;
  const member = room.getMember(userId);
  if (member) return member.powerLevel;
  const l = levels(room);
  return num(l.users[userId], l.usersDefault);
}

/** A role for a level, and the levels a role sets. */
export const ROLES = [
  { label: "Member", level: 0 },
  { label: "Moderator", level: 50 },
  { label: "Admin", level: 100 },
] as const;

export interface Powers {
  /** Remove them from the room (they can come back if it lets them). */
  kick: boolean;
  ban: boolean;
  unban: boolean;
  /** The levels you may give them, if you may change theirs at all. */
  setLevels: number[] | null;
}

/** What `me` may do to `userId` in `room`. */
export function powersOver(room: Room, me: string | null, userId: string): Powers {
  const none: Powers = { kick: false, ban: false, unban: false, setLevels: null };
  if (!me || room.getMyMembership() !== KnownMembership.Join) return none;
  const l = levels(room);
  const mine = levelOf(room, me);
  const theirs = levelOf(room, userId);
  const self = userId === me;
  // Over someone else only from above them.
  const above = !self && mine > theirs;
  const membership = room.getMember(userId)?.membership;
  const inRoom = membership === KnownMembership.Join || membership === KnownMembership.Invite || membership === KnownMembership.Knock;
  const banned = membership === KnownMembership.Ban;
  // Your own level you may lower (never past your own, so never raise it;
  // not a creator's, which isn't a number);
  // someone else's you may set up to your own, if you're above them.
  const mayChange = Number.isFinite(theirs) && mine >= l.powerLevels && (self || above);
  return {
    kick: above && inRoom && mine >= l.kick,
    ban: above && !banned && mine >= l.ban,
    // Unbanning is a leave: it takes the kick level as well as the ban level.
    unban: above && banned && mine >= l.ban && mine >= l.kick,
    setLevels: mayChange ? ROLES.map((r) => r.level).filter((lv) => lv <= mine) : null,
  };
}
