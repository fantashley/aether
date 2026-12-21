import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { MatrixEvent, MatrixEventEvent, RoomEvent, SyncState, type MatrixClient, type Room } from "matrix-js-sdk";
import { setNotifications, shouldNotify, watchNotifications } from "./notify";

const ME = "@me:hs";
const NOW = 1_800_000_000_000;

class FakeNotification {
  static permission: NotificationPermission = "granted";
  static requestPermission = vi.fn(async () => FakeNotification.permission);
  static shown: FakeNotification[] = [];
  onclick: (() => void) | null = null;
  onclose: (() => void) | null = null;
  close = vi.fn();
  constructor(
    public title: string,
    public opts: NotificationOptions,
  ) {
    FakeNotification.shown.push(this);
  }
}

beforeEach(() => {
  FakeNotification.permission = "granted";
  FakeNotification.shown = [];
  vi.stubGlobal("Notification", FakeNotification);
  localStorage.setItem("aether.notifications", "on");
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

function msg(opts: { sender?: string; ts?: number; body?: string; id?: string } = {}) {
  return new MatrixEvent({
    type: "m.room.message",
    content: { msgtype: "m.text", body: opts.body ?? "hello" },
    sender: opts.sender ?? "@bob:hs",
    event_id: opts.id ?? "$1",
    room_id: "!r",
    origin_server_ts: opts.ts ?? NOW - 1000,
  });
}

function world(opts: { notify?: boolean; membership?: string; members?: number } = {}) {
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    getUserId: () => ME,
    getSyncState: vi.fn(() => SyncState.Syncing),
    getPushActionsForEvent: vi.fn(() => ({ notify: opts.notify ?? true, tweaks: {} })),
  }) as unknown as MatrixClient;
  const room = {
    roomId: "!r",
    name: "Lounge",
    getMyMembership: () => opts.membership ?? "join",
    getMember: () => ({ name: "Bob" }),
    getJoinedMemberCount: () => opts.members ?? 5,
  } as unknown as Room;
  const live = (e: MatrixEvent, data = { liveEvent: true }) => client.emit(RoomEvent.Timeline, e, room, false, false, data as never);
  return { client, room, live };
}

describe("what notifies", () => {
  it("follows push rules, for others' recent messages in rooms you're in", () => {
    const { client, room } = world();
    expect(shouldNotify(client, msg(), room)).toBe(true);
    expect(shouldNotify(client, msg({ sender: ME }), room)).toBe(false);
    expect(shouldNotify(client, msg({ ts: NOW - 10 * 60_000 }), room)).toBe(false);
    expect(shouldNotify(world({ notify: false }).client, msg(), room)).toBe(false);
    const invited = world({ membership: "invite" });
    expect(shouldNotify(invited.client, msg(), invited.room)).toBe(false);
  });
});

describe("watching", () => {
  it("shows one, named for the room and sender, and opens the room when clicked", () => {
    const w = world();
    const onOpen = vi.fn();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen });
    w.live(msg());
    w.live(msg()); // The same event again.
    expect(FakeNotification.shown).toHaveLength(1);
    const n = FakeNotification.shown[0];
    expect(n.title).toBe("Lounge");
    expect(n.opts).toMatchObject({ body: "Bob: hello", tag: "!r" });
    n.onclick!();
    expect(onOpen).toHaveBeenCalledWith("!r");
    stop();
  });

  it("stays quiet while you're looking at that room, but not when the window is in the background", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: (id) => id === "!r", onOpen: () => {} });
    w.live(msg({ id: "$a" }));
    expect(FakeNotification.shown).toHaveLength(0);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    w.live(msg({ id: "$b" }));
    expect(FakeNotification.shown).toHaveLength(1);
    stop();
  });

  it("ignores history, the first sync, and everything when turned off", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.live(msg({ id: "$a" }), { liveEvent: false });
    vi.mocked(w.client.getSyncState).mockReturnValue(SyncState.Prepared);
    w.live(msg({ id: "$b" }));
    vi.mocked(w.client.getSyncState).mockReturnValue(SyncState.Syncing);
    localStorage.setItem("aether.notifications", "off");
    w.live(msg({ id: "$c" }));
    FakeNotification.permission = "denied";
    localStorage.setItem("aether.notifications", "on");
    w.live(msg({ id: "$d" }));
    expect(FakeNotification.shown).toHaveLength(0);
    stop();
  });

  it("waits for an encrypted message to decrypt, then asks the push rules", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    const e = msg();
    vi.spyOn(e, "shouldAttemptDecryption").mockReturnValue(true);
    w.live(e);
    expect(FakeNotification.shown).toHaveLength(0);
    e.emit(MatrixEventEvent.Decrypted, e);
    expect(FakeNotification.shown).toHaveLength(1);
    expect(w.client.getPushActionsForEvent).toHaveBeenCalledWith(e, true);
    stop();
  });

  it("stops, closing what it showed", () => {
    const w = world();
    const stop = watchNotifications(w.client, { isViewing: () => false, onOpen: () => {} });
    w.live(msg());
    stop();
    expect(FakeNotification.shown[0].close).toHaveBeenCalled();
    w.live(msg({ id: "$later" }));
    expect(FakeNotification.shown).toHaveLength(1);
  });
});

describe("the setting", () => {
  it("asks the browser once, and stays off if refused", async () => {
    FakeNotification.permission = "default";
    FakeNotification.requestPermission.mockResolvedValueOnce("denied");
    expect(await setNotifications(true)).toBe(false);
    expect(localStorage.getItem("aether.notifications")).toBe("off");
  });
});
