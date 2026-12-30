import { EventEmitter } from "events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClientEvent, MatrixEvent, RoomEvent, SyncState, type MatrixClient, type Room } from "matrix-js-sdk";

const native = vi.hoisted(() => ({
  isIOSApp: true,
  isMobileApp: true,
  isNative: true,
  deviceName: () => "Aether (iPhone)",
  onNotificationTap: vi.fn((..._: unknown[]) => () => {}),
  shownPushes: vi.fn(async (): Promise<{ id: string; roomId: string; eventId: string | null; tag?: string }[]> => []),
  notificationsAllowed: vi.fn(async () => true),
  clearPushes: vi.fn(async (_: string[]) => {}),
}));
const push = vi.hoisted(() => ({ isPushFor: vi.fn((_: unknown, tag?: string | null) => tag !== "other"), pushing: vi.fn(() => true), startPush: vi.fn(async () => {}), stopPush: vi.fn(async () => {}), namePushes: vi.fn(async (_: unknown, __: () => Iterable<[string, string]>) => {}) }));
vi.mock("../native", () => native);
vi.mock("./push", () => push);

import { setNotifications, watchNotifications } from "./notify";

const NOW = 1_800_000_000_000;
let visibility = "visible";
const shown: string[] = [];
class FakeNotification {
  static permission = "granted";
  constructor(_: string, opts: NotificationOptions) {
    shown.push(opts.body!);
  }
  close() {}
}

let stop: (() => void) | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  shown.length = 0;
  visibility = "visible";
  native.shownPushes.mockResolvedValue([]);
  vi.stubGlobal("Notification", FakeNotification);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility as DocumentVisibilityState);
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  localStorage.setItem("aether.notifications", "on");
});
afterEach(() => {
  stop?.();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

function watch(read: string[] = [], onOpen = vi.fn()) {
  const events = new Map<string, MatrixEvent>();
  const http = { authedRequest: vi.fn(async (..._: unknown[]): Promise<unknown> => Promise.reject(new Error("offline"))) };
  const room = {
    roomId: "!r",
    name: "Lounge",
    getMyMembership: () => "join",
    getMember: () => ({ name: "Bob" }),
    getJoinedMemberCount: () => 5,
    hasUserReadEvent: (_: string, id: string) => read.includes(id),
    findEventById: (id: string) => events.get(id),
  } as unknown as Room;
  const client = Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getSyncState: () => SyncState.Syncing,
    getRooms: () => [room, { roomId: "!left", name: "Old", getMyMembership: (): string => "leave" }],
    getRoom: (id: string) => (id === "!r" ? room : null),
    http,
    fetchRoomEvent: async (_: string, id: string) => (id === "$invite" ? { type: "m.room.member", state_key: "@me:hs" } : { type: "m.room.message" }),
    getPushActionsForEvent: () => ({ notify: true, tweaks: {} }),
  }) as unknown as MatrixClient;
  stop = watchNotifications(client, { isViewing: () => false, onOpen });
  const synced = () => client.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
  const message = (id: string, ts: number, relates?: object) => {
    const e = new MatrixEvent({ type: "m.room.message", content: { msgtype: "m.text", body: id, ...relates }, sender: "@bob:hs", event_id: id, room_id: "!r", origin_server_ts: ts });
    events.set(id, e);
    client.emit(RoomEvent.Timeline, e, room, false, false, { liveEvent: true } as never);
    synced();
  };
  return { client, room, message, synced, onOpen, http };
}
const see = (state: string) => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
};

const up = (...ids: string[]) => native.shownPushes.mockResolvedValue(ids.map((eventId) => ({ id: `n${eventId}`, roomId: "!r", eventId })));
const settle = () => new Promise((r) => setTimeout(r));

it("leaves what comes while the app isn't on screen to push", async () => {
  const { message } = watch();
  see("hidden");
  message("$behind", NOW - 2);
  await settle();
  up("$behind", "$caughtUp");
  see("visible");
  message("$caughtUp", NOW - 1); // Pushed while the app was suspended.
  await settle();
  expect(shown).toEqual([]);
  message("$open", NOW);
  await vi.waitFor(() => expect(shown).toEqual(["Bob: $open"]));
});

it("notifies after all, once the app is back, about what push didn't show", async () => {
  const { message } = watch();
  see("hidden");
  message("$late", NOW - 1);
  await settle();
  expect(shown).toEqual([]);
  see("visible"); // A push that comes from now on isn't shown.
  await vi.waitFor(() => expect(shown).toEqual(["Bob: $late"]));
  see("hidden");
  see("visible");
  await settle();
  expect(shown).toHaveLength(1);
});

it("keeps the names of the rooms you're in for pushes to say, also just before the app is suspended", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const { synced } = watch();
    await vi.advanceTimersByTimeAsync(2000); // Once push is on.
    push.namePushes.mockClear();
    synced();
    synced();
    await vi.advanceTimersByTimeAsync(2000);
    expect(push.namePushes).toHaveBeenCalledOnce();
    expect([...push.namePushes.mock.calls[0][1]()]).toEqual([["!r", "Lounge"]]);
    see("hidden");
    expect(push.namePushes).toHaveBeenCalledTimes(2);
    synced();
    expect(push.namePushes).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("shows them itself while push isn't on", () => {
  push.pushing.mockReturnValue(false);
  const { message } = watch();
  see("hidden");
  message("$behind", NOW + 1000);
  expect(shown).toEqual(["Bob: $behind"]);
  push.pushing.mockReturnValue(true);
});

it("takes down pushes about what's been read, and only those", async () => {
  const { message, synced } = watch(["$read"]);
  message("$read", NOW - 2);
  message("$unread", NOW - 1);
  await vi.waitFor(() => expect(native.shownPushes).toHaveBeenCalled());
  native.shownPushes.mockResolvedValueOnce([
    { id: "1", roomId: "!r", eventId: "$read" },
    { id: "2", roomId: "!r", eventId: "$unread" },
    { id: "3", roomId: "!r", eventId: "$unknown" },
    { id: "4", roomId: "!r", eventId: "$unread", tag: "other" },
  ]);
  see("visible");
  synced();
  await vi.waitFor(() => expect(native.clearPushes).toHaveBeenCalledExactlyOnceWith(["1", "4"]));
});

it("opens the room a push is about, and its thread for a reply in one", () => {
  const { message, onOpen } = watch();
  message("$plain", NOW);
  message("$reply", NOW, { "m.relates_to": { rel_type: "m.thread", event_id: "$root" } });
  const tap = native.onNotificationTap.mock.calls[0][1] as (t: object) => void;
  tap({ roomId: "!r", eventId: "$plain" });
  tap({ roomId: "!r", eventId: "$reply" });
  tap({ roomId: "!new", eventId: "$unknown" });
  (tap as (t: object, tag: string) => void)({ roomId: "!theirs" }, "other");
  expect(onOpen.mock.calls.map(([t]) => t)).toEqual([{ roomId: "!r" }, { roomId: "!r", eventId: "$reply" }, { roomId: "!new" }]);
});

it("is on while notifications are", async () => {
  watch();
  await vi.waitFor(() => expect(push.startPush).toHaveBeenCalled());
  expect(push.stopPush).not.toHaveBeenCalled();
  await setNotifications(false);
  expect(push.stopPush).toHaveBeenCalledOnce();
  push.startPush.mockClear();
  await setNotifications(true);
  await vi.waitFor(() => expect(push.startPush).toHaveBeenCalledOnce());
});

it("goes by the server for a push about a message that isn't loaded, and leaves it if that doesn't know", async () => {
  const { synced, http } = watch();
  http.authedRequest.mockResolvedValue({
    notifications: [
      { read: true, event: { event_id: "$older" } },
      { read: false, event: { event_id: "$newer" } },
    ],
  });
  up("$older", "$newer", "$unlisted", "$invite");
  synced();
  await vi.waitFor(() => expect(native.clearPushes).toHaveBeenCalledExactlyOnceWith(["n$older", "n$invite"]));
  expect(http.authedRequest).toHaveBeenCalledOnce();
});

it("leaves them if the server can't be asked", async () => {
  const { synced } = watch();
  up("$older");
  synced();
  await settle();
  expect(native.shownPushes).toHaveBeenCalled();
  expect(native.clearPushes).not.toHaveBeenCalled();
});

it("takes down an invite's push once it's declined", async () => {
  const { client, room } = watch();
  up("$invite");
  native.clearPushes.mockClear();
  client.emit(RoomEvent.MyMembership, room, "leave", "invite");
  await vi.waitFor(() => expect(native.clearPushes).toHaveBeenCalledExactlyOnceWith(["n$invite"]));
});

it("turns push off when notifications are no longer allowed in the system's settings", async () => {
  watch();
  await vi.waitFor(() => expect(push.startPush).toHaveBeenCalled());
  native.notificationsAllowed.mockResolvedValueOnce(false);
  see("visible");
  await vi.waitFor(() => expect(push.stopPush).toHaveBeenCalled());
});
