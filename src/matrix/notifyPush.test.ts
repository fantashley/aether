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
  onPushWhileOpen: vi.fn((..._: unknown[]) => {}),
  clearPushes: vi.fn(async (_: string[]) => {}),
}));
const push = vi.hoisted(() => ({ isPushFor: vi.fn((_: unknown, tag?: string | null) => tag !== "other"), pushing: vi.fn(() => true), startPush: vi.fn(async () => {}), stopPush: vi.fn(async () => {}) }));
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
  const room = {
    roomId: "!r",
    name: "Lounge",
    getMyMembership: () => "join",
    getMember: () => ({ name: "Bob" }),
    getJoinedMemberCount: () => 5,
    hasUserReadEvent: (_: string, id: string) => read.includes(id),
    findEventById: (id: string) => events.get(id),
    getLiveTimeline: () => ({ getEvents: () => [...events.values()] }),
    hasThreadUnreadNotification: () => false,
  } as unknown as Room;
  const client = Object.assign(new EventEmitter(), {
    getUserId: () => "@me:hs",
    getSyncState: () => SyncState.Syncing,
    getRoom: (id: string) => (id === "!r" ? room : null),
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
  return { message, synced, onOpen };
}
const see = (state: string) => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
};

it("leaves what comes while the app isn't on screen to push, then and once it's back", () => {
  const { message } = watch();
  see("hidden");
  message("$behind", NOW + 1000);
  vi.mocked(Date.now).mockReturnValue(NOW + 60_000);
  see("visible");
  message("$caughtUp", NOW + 30_000);
  expect(shown).toEqual([]);
  message("$open", NOW + 61_000);
  expect(shown).toEqual(["Bob: $open"]);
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

it("notifies after all about one whose push comes too late to be shown", () => {
  const { message } = watch();
  const arrive = native.onPushWhileOpen.mock.calls[0][0] as (id: string, tag?: string) => void;
  message("$before", NOW - 1000); // Sent as the app was being opened, or by a slow clock.
  expect(shown).toEqual([]);
  arrive("$before", "other");
  expect(shown).toEqual([]);
  arrive("$before");
  arrive("$before");
  expect(shown).toEqual(["Bob: $before"]);
  arrive("$first"); // Before the sync that brings it.
  message("$first", NOW - 500);
  expect(shown).toEqual(["Bob: $before", "Bob: $first"]);
});

it("takes down pushes about older messages than it has, once all is read", async () => {
  const { message, synced } = watch(["$last"]);
  message("$last", NOW);
  see("visible");
  native.shownPushes.mockResolvedValue([{ id: "1", roomId: "!r", eventId: "$older" }]);
  synced(); // May have been asked for before the push.
  await new Promise((r) => setTimeout(r));
  expect(native.clearPushes).not.toHaveBeenCalled();
  synced();
  await vi.waitFor(() => expect(native.clearPushes).toHaveBeenCalledExactlyOnceWith(["1"]));
  native.shownPushes.mockResolvedValue([]);
});

it("turns push off when notifications are no longer allowed in the system's settings", async () => {
  watch();
  await vi.waitFor(() => expect(push.startPush).toHaveBeenCalled());
  native.notificationsAllowed.mockResolvedValueOnce(false);
  see("visible");
  await vi.waitFor(() => expect(push.stopPush).toHaveBeenCalled());
});
