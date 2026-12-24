import { useCallback, createContext, useContext, useEffect, useMemo, useReducer, useState, useSyncExternalStore } from "react";
import {
  ClientEvent,
  EventType,
  KnownMembership,
  MatrixEventEvent,
  RoomEvent,
  RoomMemberEvent,
  RoomStateEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type Room,
  type RoomState,
} from "matrix-js-sdk";
import { catchUp, type TimelineView } from "./timelineView";
import { lastActive } from "./roomActivity";
import { useOpened } from "./freshness";
import { isMarkedUnread } from "./roomActions";

export const ClientContext = createContext<MatrixClient | null>(null);

export function useClient(): MatrixClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useClient outside ClientContext");
  return client;
}

/** Follow the room's state, re-rendering when it changes. */
export function useRoomState(room: Room): number {
  const client = useClient();
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const onEvent = (_e: MatrixEvent, state: RoomState) => {
      if (state.roomId === room.roomId) setVersion((v) => v + 1);
    };
    client.on(RoomStateEvent.Events, onEvent);
    return () => {
      client.off(RoomStateEvent.Events, onEvent);
    };
  }, [client, room]);
  return version;
}

/** Re-render (at most once per frame) whenever any of the given client events fire. */
export function useClientTick(client: MatrixClient, events: string[], filter?: (...args: unknown[]) => boolean) {
  const [tick, bump] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    let frame = 0;
    const onEvent = (...args: unknown[]) => {
      if (filter && !filter(...args)) return;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        bump();
      });
    };
    // The SDK's emitter is strongly typed per event; we only need "something changed".
    const emitter = client as unknown as {
      on(e: string, f: (...a: unknown[]) => void): void;
      off(e: string, f: (...a: unknown[]) => void): void;
    };
    events.forEach((e) => emitter.on(e, onEvent));
    return () => {
      cancelAnimationFrame(frame);
      events.forEach((e) => emitter.off(e, onEvent));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, ...events]);
  return tick;
}

export function useSyncState(client: MatrixClient): SyncState | null {
  // Not state set by an effect's listener: the saved rooms are often ready
  // between the first render and its effects, and that would go unnoticed.
  return useSyncExternalStore(
    useCallback(
      (onChange: () => void) => {
        client.on(ClientEvent.Sync, onChange);
        return () => void client.off(ClientEvent.Sync, onChange);
      },
      [client],
    ),
    () => client.getSyncState(),
  );
}

export type RoomGroup = "invites" | "favorites" | "people" | "rooms" | "low";

export interface RoomSummary {
  room: Room;
  group: RoomGroup;
  unread: number;
  highlight: number;
  /** Marked as unread by you, whatever the counts. */
  marked: boolean;
}

export function directRoomIds(client: MatrixClient): Set<string> {
  const content = client.getAccountData(EventType.Direct)?.getContent<Record<string, string[]>>() ?? {};
  return new Set(Object.values(content).flat());
}

export function useRoomList(client: MatrixClient): RoomSummary[] {
  const tick = useClientTick(client, [
    ClientEvent.Room,
    ClientEvent.DeleteRoom,
    ClientEvent.AccountData,
    RoomEvent.AccountData,
    RoomEvent.Timeline,
    RoomEvent.Name,
    RoomEvent.MyMembership,
    RoomEvent.Receipt,
    RoomEvent.Tags,
    RoomEvent.UnreadNotifications,
  ]);
  // A space's rooms can change by state alone, with no timeline event.
  const spaceTick = useClientTick(client, [RoomStateEvent.Events], (event) => (event as MatrixEvent)?.getType?.() === EventType.SpaceChild);
  // The saved rooms may all come in before the events above are listened for.
  const opened = useOpened(client);

  return useMemo(() => {
    const direct = directRoomIds(client);
    // Most recently active first, thread replies included.
    const active = new Map<Room, number>();
    const activeAt = (room: Room) => {
      let ts = active.get(room);
      if (ts === undefined) active.set(room, (ts = lastActive(room)));
      return ts;
    };
    return client
      .getVisibleRooms()
      // Spaces aren't rooms to read; an invitation to one shows with the other invites.
      .filter((room) => !room.isSpaceRoom() || room.getMyMembership() === KnownMembership.Invite)
      .filter((room) => {
        const m = room.getMyMembership();
        return m === KnownMembership.Join || m === KnownMembership.Invite;
      })
      .map<RoomSummary>((room) => {
        const tags = room.tags ?? {};
        let group: RoomGroup = "rooms";
        if (room.getMyMembership() === KnownMembership.Invite) group = "invites";
        else if (tags["m.favourite"]) group = "favorites";
        else if (tags["m.lowpriority"]) group = "low";
        else if (direct.has(room.roomId) || room.getDMInviter()) group = "people";
        return {
          room,
          group,
          unread: room.getUnreadNotificationCount() ?? 0,
          highlight: room.getUnreadNotificationCount("highlight" as never) ?? 0,
          marked: isMarkedUnread(room),
        };
      })
      .sort((a, b) => activeAt(b.room) - activeAt(a.room));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, tick, spaceTick, opened]);
}

/**
 * A room's timeline events, re-read whenever the room changes: the live
 * timeline, or what `view` holds (bump `version` when it moves). A view
 * following the live end takes in new messages as they arrive.
 */
export function useTimeline(client: MatrixClient, room: Room, view?: TimelineView | null, version = 0): MatrixEvent[] {
  const tick = useClientTick(
    client,
    [
      RoomEvent.Timeline,
      RoomEvent.TimelineReset,
      RoomEvent.LocalEchoUpdated,
      RoomEvent.Redaction,
      MatrixEventEvent.Replaced,
      MatrixEventEvent.Decrypted,
      "Relations.add",
      "Relations.remove",
      "Relations.redaction",
    ],
    (...args) => {
      // Room events carry the room as an argument somewhere; ignore other rooms.
      const r = args.find((a): a is Room => !!a && typeof a === "object" && "roomId" in a && "getLiveTimeline" in a);
      return !r || r.roomId === room.roomId;
    },
  );
  return useMemo(
    () => {
      if (!view) return [...room.getLiveTimeline().getEvents()];
      catchUp(view);
      return view.window.getEvents();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [room, tick, view, version],
  );
}

export function useTypingMembers(client: MatrixClient, room: Room): string[] {
  const tick = useClientTick(client, [RoomMemberEvent.Typing]);
  return useMemo(
    () =>
      room
        .getMembers()
        .filter((m) => m.typing && m.userId !== client.getUserId())
        .map((m) => m.name),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [room, tick],
  );
}
