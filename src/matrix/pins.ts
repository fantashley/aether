import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { EventType, MatrixEvent, RoomEvent, RoomStateEvent, type MatrixClient, type Room } from "matrix-js-sdk";
import { useClientTick } from "./hooks";

/** The room's pinned messages, oldest pin first, as m.room.pinned_events lists them. */
export function pinnedIds(room: Room): string[] {
  return listOf(room.currentState.getStateEvents(EventType.RoomPinnedEvents, "")?.getContent().pinned);
}

/** Whether you may pin and unpin messages here. */
export function canPin(client: MatrixClient, room: Room): boolean {
  const me = client.getUserId();
  return !!me && room.currentState.maySendStateEvent(EventType.RoomPinnedEvents, me);
}

// Each room's pin changes, one after another.
const queues = new Map<string, Promise<void>>();

/** Event IDs from a pinned-events content, once each. */
function listOf(pinned: unknown): string[] {
  if (!Array.isArray(pinned)) return [];
  return [...new Set(pinned.filter((id): id is string => typeof id === "string" && id.startsWith("$")))];
}

/**
 * Pin or unpin a message. A new pin goes last, as the newest. Each change
 * starts from the server's list as it is then, not from what sync has shown
 * so far, so others' pins and our own quick earlier changes all stay; and
 * changes in a room go one at a time.
 */
export function setPinned(client: MatrixClient, room: Room, eventId: string, pinned: boolean): Promise<void> {
  const run = async () => {
    let now: string[];
    try {
      now = listOf((await client.getStateEvent(room.roomId, EventType.RoomPinnedEvents, "")).pinned);
    } catch (err) {
      // No pins yet.
      if ((err as { errcode?: string }).errcode !== "M_NOT_FOUND") throw err;
      now = [];
    }
    if (now.includes(eventId) === pinned) return;
    const next = pinned ? [...now, eventId] : now.filter((id) => id !== eventId);
    await client.sendStateEvent(room.roomId, EventType.RoomPinnedEvents, { pinned: next }, "");
  };
  const prior = queues.get(room.roomId) ?? Promise.resolve();
  const mine = prior.then(run, run);
  const tail = mine.catch(() => {});
  queues.set(room.roomId, tail);
  void tail.then(() => queues.get(room.roomId) === tail && queues.delete(room.roomId));
  return mine;
}

const isPinState = (event: unknown) => (event as MatrixEvent | undefined)?.getType?.() === EventType.RoomPinnedEvents;

/** The room's pins, and whether you may change them, kept current as its state changes. */
export function usePins(client: MatrixClient, room: Room): { ids: string[]; can: boolean } {
  // Power levels decide who may pin.
  const tick = useClientTick(client, [RoomStateEvent.Events], (event) => isPinState(event) || (event as MatrixEvent | undefined)?.getType?.() === EventType.RoomPowerLevels);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ({ ids: pinnedIds(room), can: canPin(client, room) }), [client, room, tick]);
}

/** The pins of the room being shown, for each message's Pin and Unpin. */
export const PinsContext = createContext<{ ids: string[]; can: boolean; set(eventId: string, pinned: boolean): Promise<void> } | null>(null);
export const usePinsHere = () => useContext(PinsContext);

/**
 * A pinned message: from memory, or else fetched (and decrypted) from the
 * server. Null while loading; "gone" if it can't be had (deleted, or never
 * visible to you).
 */
export function usePinnedEvent(client: MatrixClient, room: Room, eventId: string): MatrixEvent | "gone" | null {
  const known = room.findEventById(eventId);
  const [fetched, setFetched] = useState<{ id: string; event: MatrixEvent | "gone" } | null>(null);
  // Deleted since it was fetched (or while it was): a copy outside the timeline never learns of it.
  const [deleted, setDeleted] = useState<string | null>(null);
  useEffect(() => {
    const onEvent = (event: MatrixEvent) => {
      if (event.getType() === EventType.RoomRedaction && event.getAssociatedId() === eventId) setDeleted(eventId);
    };
    room.on(RoomEvent.Timeline, onEvent);
    room.on(RoomEvent.Redaction, onEvent);
    return () => {
      room.off(RoomEvent.Timeline, onEvent);
      room.off(RoomEvent.Redaction, onEvent);
    };
  }, [room, eventId]);
  useEffect(() => {
    if (known) return;
    let live = true;
    (async () => {
      try {
        const event = new MatrixEvent(await client.fetchRoomEvent(room.roomId, eventId));
        if (event.isEncrypted()) await client.decryptEventIfNeeded(event);
        if (live) setFetched({ id: eventId, event: event.isRedacted() ? "gone" : event });
      } catch {
        if (live) setFetched({ id: eventId, event: "gone" });
      }
    })();
    return () => {
      live = false;
    };
  }, [client, room, eventId, known]);
  if (deleted === eventId) return "gone";
  if (known) return known.isRedacted() ? "gone" : known;
  return fetched?.id === eventId ? fetched.event : null;
}
