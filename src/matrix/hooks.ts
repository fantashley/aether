import { createContext, useContext, useEffect, useMemo, useReducer, useState } from "react";
import {
  ClientEvent,
  EventType,
  KnownMembership,
  MatrixEventEvent,
  RoomEvent,
  RoomMemberEvent,
  SyncState,
  type MatrixClient,
  type MatrixEvent,
  type Room,
} from "matrix-js-sdk";

export const ClientContext = createContext<MatrixClient | null>(null);

export function useClient(): MatrixClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useClient outside ClientContext");
  return client;
}

/** Re-render (at most once per frame) whenever any of the given client events fire. */
function useClientTick(client: MatrixClient, events: string[], filter?: (...args: unknown[]) => boolean) {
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
  const [state, setState] = useState<SyncState | null>(client.getSyncState());
  useEffect(() => {
    const onSync = (s: SyncState) => setState(s);
    client.on(ClientEvent.Sync, onSync);
    return () => {
      client.off(ClientEvent.Sync, onSync);
    };
  }, [client]);
  return state;
}

export type RoomGroup = "invites" | "favourites" | "people" | "rooms" | "low";

export interface RoomSummary {
  room: Room;
  group: RoomGroup;
  unread: number;
  highlight: number;
}

function directRoomIds(client: MatrixClient): Set<string> {
  const content = client.getAccountData(EventType.Direct)?.getContent<Record<string, string[]>>() ?? {};
  return new Set(Object.values(content).flat());
}

export function useRoomList(client: MatrixClient): RoomSummary[] {
  const tick = useClientTick(client, [
    ClientEvent.Room,
    ClientEvent.DeleteRoom,
    ClientEvent.AccountData,
    RoomEvent.Timeline,
    RoomEvent.Name,
    RoomEvent.MyMembership,
    RoomEvent.Receipt,
    RoomEvent.Tags,
    RoomEvent.UnreadNotifications,
  ]);

  return useMemo(() => {
    const direct = directRoomIds(client);
    return client
      .getVisibleRooms()
      .filter((room) => !room.isSpaceRoom())
      .filter((room) => {
        const m = room.getMyMembership();
        return m === KnownMembership.Join || m === KnownMembership.Invite;
      })
      .map<RoomSummary>((room) => {
        const tags = room.tags ?? {};
        let group: RoomGroup = "rooms";
        if (room.getMyMembership() === KnownMembership.Invite) group = "invites";
        else if (tags["m.favourite"]) group = "favourites";
        else if (tags["m.lowpriority"]) group = "low";
        else if (direct.has(room.roomId) || room.getDMInviter()) group = "people";
        return {
          room,
          group,
          unread: room.getUnreadNotificationCount() ?? 0,
          highlight: room.getUnreadNotificationCount("highlight" as never) ?? 0,
        };
      })
      .sort((a, b) => b.room.getLastActiveTimestamp() - a.room.getLastActiveTimestamp());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, tick]);
}

/** Live timeline events for a room, re-read whenever the room changes. */
export function useTimeline(client: MatrixClient, room: Room): MatrixEvent[] {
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
    () => [...room.getLiveTimeline().getEvents()],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [room, tick],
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

// ---------------------------------------------------------------------------
// Media. Servers on Matrix 1.11+ require authenticated media, so <img src>
// can't point at the homeserver directly: fetch with the token, hand out a
// blob: URL, and keep it cached for the life of the page.

const mediaCache = new Map<string, Promise<string>>();

export function useMxcUrl(
  client: MatrixClient,
  mxc: string | null | undefined,
  size?: { width: number; height: number; method?: "crop" | "scale" },
): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const httpUrl = useMemo(() => {
    if (!mxc?.startsWith("mxc://")) return null;
    return client.mxcUrlToHttp(
      mxc,
      size?.width,
      size?.height,
      size?.method ?? "scale",
      false,
      true,
      true,
    );
  }, [client, mxc, size?.width, size?.height, size?.method]);

  useEffect(() => {
    setUrl(null);
    if (!httpUrl) return;
    let cancelled = false;
    let pending = mediaCache.get(httpUrl);
    if (!pending) {
      pending = fetch(httpUrl, { headers: { Authorization: `Bearer ${client.getAccessToken()}` } }).then(
        async (res) => {
          if (!res.ok) throw new Error(`media ${res.status}`);
          return URL.createObjectURL(await res.blob());
        },
      );
      pending.catch(() => mediaCache.delete(httpUrl!));
      mediaCache.set(httpUrl, pending);
    }
    pending.then(
      (u) => !cancelled && setUrl(u),
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, [client, httpUrl]);

  return url;
}
