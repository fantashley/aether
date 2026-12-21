// Room upgrades: a tombstone points an old room at its replacement, and the
// replacement's create event (or MSC3946 predecessor event) points back.
import { EventType, KnownMembership, RoomStateEvent, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useEffect, useState } from "react";
import { isServerName } from "./rooms";

export interface Successor {
  roomId: string;
  /** Why it was replaced, as the person upgrading it put it. */
  reason: string | null;
  /** Servers to join it through. */
  via: string[];
}

export interface Predecessor {
  roomId: string;
  /** The last message there, to open it at. */
  eventId?: string;
  via: string[];
}

const serverOf = (id: string | undefined | null) => (id && id.includes(":") ? id.slice(id.indexOf(":") + 1) : null);

/**
 * A room ID that could be real: `!opaque:server`, or (room version 12 on)
 * a bare `!opaque`, with no space or colon in the opaque part.
 */
export function isRoomId(id: unknown): id is string {
  if (typeof id !== "string") return false;
  const colon = id.indexOf(":");
  const opaque = colon < 0 ? id : id.slice(0, colon);
  if (!/^![^\s:]+$/.test(opaque) || /[\s\u0000-\u001f]/.test(id)) return false;
  return colon < 0 || isServerName(id.slice(colon + 1));
}

/** The room that replaced this one, if it has been. */
export function successorOf(room: Room): Successor | null {
  const tomb = room.currentState.getStateEvents(EventType.RoomTombstone, "");
  const content = tomb?.getContent() ?? {};
  const roomId: unknown = content.replacement_room;
  if (!isRoomId(roomId) || roomId === room.roomId) return null;
  const via = [...new Set([serverOf(tomb!.getSender()), serverOf(roomId)].filter((s): s is string => !!s))];
  const reason = typeof content.body === "string" && content.body.trim() ? content.body.trim() : null;
  return { roomId, reason, via };
}

/** The room this one replaced, if any. */
export function predecessorOf(room: Room): Predecessor | null {
  const found = room.findPredecessor(true);
  if (!found || found.roomId === room.roomId || !isRoomId(found.roomId)) return null;
  const via = found.viaServers?.length ? found.viaServers : [serverOf(found.roomId)].filter((s): s is string => !!s);
  return { roomId: found.roomId, eventId: found.eventId, via };
}

/** Follows the room's successor and predecessor as its state changes. */
export function useSuccession(client: MatrixClient, room: Room): { successor: Successor | null; predecessor: Predecessor | null } {
  const [, tick] = useState(0);
  useEffect(() => {
    const kinds: string[] = [EventType.RoomTombstone, EventType.RoomCreate, EventType.RoomPredecessor];
    const on = (event: MatrixEvent) => {
      if (event.getRoomId() === room.roomId && kinds.includes(event.getType())) tick((n) => n + 1);
    };
    client.on(RoomStateEvent.Events, on);
    return () => {
      client.off(RoomStateEvent.Events, on);
    };
  }, [client, room]);
  return { successor: successorOf(room), predecessor: predecessorOf(room) };
}

/** Opens a room of the upgrade chain, joining it first if we aren't in it yet. */
export async function enterRoom(client: MatrixClient, target: { roomId: string; via: string[] }): Promise<void> {
  if (client.getRoom(target.roomId)?.getMyMembership() === KnownMembership.Join) return;
  await client.joinRoom(target.roomId, { viaServers: target.via });
}
