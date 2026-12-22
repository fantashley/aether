import { beforeEach, describe, expect, it, vi } from "vitest";
import { ClientEvent, MatrixEvent, MsgType, Room, SyncState, createClient, type MatrixClient } from "matrix-js-sdk";
import { SyncApi } from "matrix-js-sdk/lib/sync";
import { useLayoutEffect } from "react";
import { cleanup, renderHook } from "@testing-library/react";
import { useSyncState } from "./hooks";
import { useOpened, hasOpened, isFresh, isLive, refuseSendsWhenStale, refuseWhenStale, trackFreshness } from "./freshness";

const BASE = "https://hs.example";
let client: MatrixClient;
let room: Room;
const sent = vi.fn();
const startAgain = vi.fn(() => true);
beforeEach(() => {
  for (const f of [sent, startAgain]) f.mockClear();
  client = createClient({
    baseUrl: BASE,
    userId: "@me:hs",
    accessToken: "t",
    fetchFn: refuseWhenStale(
      async (input) => {
        sent(String(input));
        return new Response(JSON.stringify({ event_id: "$1" }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
      () => client,
    ),
  });
  room = new Room("!r:hs", client, "@me:hs");
  client.store.storeRoom(room);
  trackFreshness(client, startAgain);
  expect(refuseSendsWhenStale(client)).toBe(true);
});
const sync = (state: SyncState, data: object = {}) => client.emit(ClientEvent.Sync, state, null, data);
const cached = () => sync(SyncState.Prepared, { fromCache: true });
const now = () => [hasOpened(client), isLive(client), isFresh(client)];
const send = () => client.sendMessage(room.roomId, { msgtype: MsgType.Text, body: "hi" });

describe("whether rooms are current enough to act on", () => {
  it("isn't so on saved rooms, is once the server is heard, and isn't while sync fails", () => {
    expect(now()).toEqual([false, false, false]);
    cached();
    expect(now()).toEqual([true, false, false]);
    sync(SyncState.Error);
    expect(now()).toEqual([true, false, false]);
    sync(SyncState.Prepared);
    expect(now()).toEqual([true, true, true]);
    sync(SyncState.Reconnecting);
    expect(now()).toEqual([true, true, true]);
    sync(SyncState.Error);
    expect(now()).toEqual([true, true, false]);
    sync(SyncState.Catchup);
    expect(now()).toEqual([true, true, false]);
    sync(SyncState.Syncing);
    expect(now()).toEqual([true, true, true]);
  });

  /** The SDK's own sync code taking in `rooms`, as the client's running sync or some other. */
  async function takeIn(running = true) {
    const api = new SyncApi(client, {}, {} as never) as unknown as Record<string, (...a: unknown[]) => Promise<void>>;
    if (running) (client as unknown as { syncApi: unknown }).syncApi = api;
    // A room the SDK can't work with: fails inside.
    await api.injectRoomEvents(null, [], undefined).catch(() => {});
  }

  it("stays stale if the SDK failed to take something in, before or after the server was heard", async () => {
    cached();
    await takeIn();
    sync(SyncState.Prepared);
    sync(SyncState.Syncing);
    expect(now()).toEqual([true, false, false]);
    expect(startAgain).toHaveBeenCalledTimes(1);
  });

  it("stops being fresh if that happens later", async () => {
    sync(SyncState.Prepared);
    await takeIn();
    sync(SyncState.Syncing);
    expect(isFresh(client)).toBe(false);
  });

  it("keeps to not changing a room it couldn't take in, if the client won't be started again", async () => {
    startAgain.mockReturnValue(false);
    sync(SyncState.Prepared);
    const api = new SyncApi(client, {}, {} as never) as unknown as Record<string, (...a: unknown[]) => Promise<void>>;
    (client as unknown as { syncApi: unknown }).syncApi = api;
    const broken = new Room("!broken:hs", client, "@me:hs");
    client.store.storeRoom(broken);
    await api.injectRoomEvents(broken, null, undefined).catch(() => {});
    sync(SyncState.Syncing);
    expect(isFresh(client, "!broken:hs")).toBe(false);
    await expect(client.sendMessage("!broken:hs", { msgtype: MsgType.Text, body: "hi" })).rejects.toThrow(/catching up/);
    await expect(client.sendStateEvent("!broken:hs", "m.room.topic" as never, { topic: "x" } as never)).rejects.toMatchObject({ httpStatus: 409 });
    expect(sent).not.toHaveBeenCalled();
    // Others go on.
    expect(isFresh(client, room.roomId)).toBe(true);
    await send();
    expect(sent).toHaveBeenCalledTimes(1);
    // With no telling which room, none do.
    await api.processSyncResponse({}, null).catch(() => {});
    sync(SyncState.Syncing);
    expect(isFresh(client, room.roomId)).toBe(false);
    startAgain.mockReturnValue(true);
  });

  it("doesn't mind other rooms looked into", async () => {
    sync(SyncState.Prepared);
    await takeIn(false);
    expect(startAgain).not.toHaveBeenCalled();
    expect(isFresh(client)).toBe(true);
  });

  it("asks for them afresh if the server refuses where they left off, not for another refusal", async () => {
    const answer = (status: number) => refuseWhenStale(async () => new Response("{}", { status }), () => client);
    cached();
    await answer(400)(`${BASE}/_matrix/client/v3/pushrules/`);
    await answer(400)(`${BASE}/_matrix/client/v3/sync?timeout=0`);
    await answer(502)(`${BASE}/_matrix/client/v3/sync?timeout=0&since=s1`);
    expect(startAgain).not.toHaveBeenCalled();
    await answer(400)(`${BASE}/_matrix/client/v3/sync?timeout=0&since=s1`);
    expect(startAgain).toHaveBeenCalledTimes(1);
  });
});

describe("refusing changes meanwhile", () => {
  it("sends no message, even with sync failing later, and sends once caught up", async () => {
    cached();
    await expect(send()).rejects.toThrow(/catching up/);
    expect(sent).not.toHaveBeenCalled();
    for (const e of room.getLiveTimeline().getEvents()) client.cancelPendingEvent(e);
    sync(SyncState.Prepared);
    await send();
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["POST", "/_matrix/client/v3/createRoom", true],
    ["PUT", "/_matrix/client/v3/user/%40me%3Ahs/account_data/m.direct", true],
    ["PUT", "/_matrix/client/v3/rooms/!r%3Ahs/state/m.room.member/x", true],
    ["POST", "/_matrix/client/v3/join/!r%3Ahs", true],
    ["POST", "/_matrix/media/v3/upload?filename=a", true],
    ["PUT", "/_matrix/client/v3/pushrules/global/room/!r%3Ahs", true],
    ["DELETE", "/_matrix/client/v3/pushrules/global/room/!r%3Ahs", true],
    ["GET", "/_matrix/client/v3/pushrules/", false],
    ["GET", "/_matrix/client/v3/rooms/!r%3Ahs/messages", false],
    ["POST", "/_matrix/client/v3/user/%40me%3Ahs/filter", false],
    ["POST", "/_matrix/client/v3/keys/query", false],
    ["PUT", "/_matrix/client/v3/sendToDevice/m.x/1", false],
    ["POST", "/_matrix/client/v3/rooms/!r%3Ahs/receipt/m.read/%24e", false],
    ["POST", "/_matrix/client/v3/logout", false],
  ])("%s %s: refused %s", async (method, path, refused) => {
    cached();
    const get = refuseWhenStale(async () => new Response("{}"), () => client);
    if (refused) expect((await get(BASE + path, { method })).status).toBe(409);
    else expect((await get(BASE + path, { method })).ok).toBe(true);
    sync(SyncState.Syncing);
    expect((await get(BASE + path, { method })).ok).toBe(true);
  });

  it("sends nothing into a room that turned encryption on meanwhile, with no encryption here", async () => {
    cached();
    room.currentState.setStateEvents([
      new MatrixEvent({ type: "m.room.encryption", state_key: "", room_id: room.roomId, sender: "@me:hs", event_id: "$enc", content: { algorithm: "m.megolm.v1.aes-sha2" } }),
    ]);
    sync(SyncState.Prepared);
    expect(client.getCrypto()).toBeUndefined();
    await expect(send()).rejects.toThrow(/encryption/);
    expect(sent).not.toHaveBeenCalled();
  });

  it("doesn't have the SDK send stale account data again later", async () => {
    cached();
    await expect(client.setAccountDataRaw("m.direct" as never, {} as never)).rejects.toMatchObject({ httpStatus: 409 });
    client.clientRunning = true;
    await expect(client.setAccountData("m.direct" as never, { a: ["b"] } as never)).rejects.toMatchObject({ httpStatus: 409 });
    expect(sent).not.toHaveBeenCalled();
  });
});

describe("a sync that has to wait", () => {
  it("isn't asked for until then, and can be given up", async () => {
    let go = () => {};
    const asked = vi.fn(async () => new Response("{}"));
    const get = refuseWhenStale(asked, () => client, () => new Promise<void>((r) => (go = r)));
    const url = `${BASE}/_matrix/client/v3/sync?since=s1`;
    const stop = new AbortController();
    const given = get(url, { signal: stop.signal });
    stop.abort();
    await expect(given).rejects.toThrow(/Abort/);
    const held = get(url);
    await get(`${BASE}/_matrix/client/v3/pushrules/`);
    expect(asked).toHaveBeenCalledTimes(1);
    go();
    await held;
    expect(asked).toHaveBeenCalledTimes(2);
  });
});

describe("showing it", () => {
  it("notices rooms that are ready between the first render and its effects", () => {
    vi.spyOn(client, "getSyncState").mockImplementation(() => (hasOpened(client) ? SyncState.Prepared : null));
    const { result } = renderHook(() => {
      const seen = [useOpened(client), useSyncState(client)];
      useLayoutEffect(() => {
        if (!hasOpened(client)) cached();
      }, []);
      return seen;
    });
    expect(result.current).toEqual([true, SyncState.Prepared]);
    cleanup();
  });
});
