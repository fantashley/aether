import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";

const native = vi.hoisted(() => ({
  isIOSApp: true,
  deviceName: () => "Aether (iPhone)",
  pushToken: vi.fn(async () => ({ token: "dG9rZW4=", sandbox: false, turn: 1 })),
  stopPushes: vi.fn(async () => {}),
  saveRoomNames: vi.fn(async (_: { turn: number; order: number; tag: string; names: Record<string, string> }) => {}),
}));
vi.mock("../native", () => native);

let push: typeof import("./push");
const server = (userId = "@me:hs") => {
  const pushers = new Map<string, Record<string, unknown>>();
  const client = {
    getUserId: () => userId,
    setPusher: vi.fn(async (p: { pushkey: string; app_id: string }) => void pushers.set(`${p.app_id} ${p.pushkey}`, p)),
    removePusher: vi.fn(async (pushkey: string, appId: string) => void pushers.delete(`${appId} ${pushkey}`)),
  };
  return { client: client as typeof client & MatrixClient, pushers };
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  localStorage.clear();
  vi.resetModules();
  push = await import("./push");
});

describe("push notifications", () => {
  /** Hold back the server's next answer to `call`, and what it does, until the returned function is called. */
  const hold = <A extends unknown[]>(call: { mockImplementationOnce(f: (...args: A) => Promise<undefined>): unknown; getMockImplementation(): ((...args: A) => Promise<unknown>) | undefined }) => {
    const usual = call.getMockImplementation()!;
    let go!: () => void;
    const held = new Promise<void>((r) => (go = r));
    call.mockImplementationOnce(async (...args) => void (await held, await usual(...args)));
    return go;
  };

  it("asks the homeserver to push to this device, saying nothing of the message", async () => {
    const { client } = server();
    expect(push.pushing(client)).toBe(false);
    await push.startPush(client);
    expect(client.setPusher).toHaveBeenCalledExactlyOnceWith({
      kind: "http",
      app_id: "com.fantashley.aether.ios",
      pushkey: "dG9rZW4=",
      app_display_name: "Aether",
      device_display_name: "Aether (iPhone)",
      lang: navigator.language,
      append: false,
      data: {
        url: "https://matrix.fantashley.com/_matrix/push/v1/notify",
        format: "event_id_only",
        default_payload: { aps: { alert: { body: "New message" }, sound: "default", "mutable-content": 1 }, tag: expect.any(String) },
      },
    });
    expect(push.pushing(client)).toBe(true);
    const { tag } = (client.setPusher.mock.calls[0][0] as unknown as { data: { default_payload: { tag: string } } }).data.default_payload;
    expect(push.isPushFor(client, tag)).toBe(true);
    expect(push.isPushFor(client, "another")).toBe(false);
    const other = server("@other:hs").client;
    expect([push.pushing(other), push.isPushFor(other, tag)]).toEqual([false, false]);
    await push.startPush(client); // Nothing more to do.
    expect(client.setPusher).toHaveBeenCalledOnce();
  });

  describe("rooms' names", () => {
    const tag = () => JSON.parse(localStorage.getItem("aether.push")!).tag as string;
    const names = (...all: [string, string][]) => () => all;

    it("are kept for its pushes while it's on, and saved only when they change", async () => {
      const { client } = server();
      const ask = vi.fn(names(["!a", "Alice"], ["!b", "  Lounge\n\ud800 "], ["!c", " "], ["!d", "👋".repeat(200)]));
      await push.namePushes(client, ask);
      expect(ask).not.toHaveBeenCalled();
      await push.startPush(client);
      await push.namePushes(client, ask);
      await push.namePushes(client, ask);
      expect(native.saveRoomNames).toHaveBeenCalledExactlyOnceWith({ turn: 1, order: 1, tag: tag(), names: { "!a": "Alice", "!b": "Lounge \ufffd", "!d": "👋".repeat(100) } });
      await push.namePushes(client, names(["!a", "Alicia"]));
      expect(native.saveRoomNames).toHaveBeenLastCalledWith({ turn: 1, order: 2, tag: tag(), names: { "!a": "Alicia" } });
    });

    it("are saved again after a failure, and after being off", async () => {
      const { client } = server();
      const all = names(["!a", "Alice"]);
      await push.startPush(client);
      native.saveRoomNames.mockRejectedValueOnce("full");
      await push.namePushes(client, all);
      await push.namePushes(client, all);
      expect(native.saveRoomNames).toHaveBeenCalledTimes(2);
      client.removePusher.mockRejectedValueOnce(new Error("offline")); // So that the tag stays.
      await push.stopPush(client);
      await push.startPush(client);
      await push.namePushes(client, all);
      expect(native.saveRoomNames).toHaveBeenCalledTimes(3);
    });

    it("are sent at once while others are being saved, and say which time push was turned on", async () => {
      const { client } = server();
      await push.startPush(client);
      const go = hold(native.saveRoomNames);
      const first = push.namePushes(client, names(["!a", "Alice"]));
      await push.namePushes(client, names(["!a", "Alicia"]));
      expect(native.saveRoomNames.mock.calls.map(([n]) => [n.turn, n.order, n.names["!a"]])).toEqual([[1, 1, "Alice"], [1, 2, "Alicia"]]);
      await push.stopPush(client);
      go();
      await first;
      await push.namePushes(client, names(["!a", "Alicia"]));
      expect(native.saveRoomNames).toHaveBeenCalledTimes(2);
      native.pushToken.mockResolvedValueOnce({ token: "dG9rZW4=", sandbox: false, turn: 3 });
      await push.startPush(client);
      await push.namePushes(client, names(["!a", "Alicia"]));
      expect(native.saveRoomNames.mock.lastCall![0]).toMatchObject({ turn: 3, order: 3 });
    });
  });

  it("goes through Apple's development server for a build signed for it", async () => {
    native.pushToken.mockResolvedValueOnce({ token: "dG9rZW4=", sandbox: true, turn: 1 });
    const { client } = server();
    await push.startPush(client);
    expect(client.setPusher.mock.calls[0][0].app_id).toBe("com.fantashley.aether.ios.dev");
  });

  it("replaces an old token", async () => {
    const { client, pushers } = server();
    await push.startPush(client);
    vi.resetModules();
    push = await import("./push"); // As the app starts again.
    native.pushToken.mockResolvedValueOnce({ token: "bmV3", sandbox: false, turn: 1 });
    await push.startPush(client);
    expect([...pushers.keys()]).toEqual(["com.fantashley.aether.ios bmV3"]);
  });

  it("isn't on when it failed, and can be tried again", async () => {
    const { client } = server();
    client.setPusher.mockRejectedValueOnce(new Error("offline"));
    await push.startPush(client);
    expect(push.pushing(client)).toBe(false);
    await push.startPush(client);
    expect(push.pushing(client)).toBe(true);
  });

  it("doesn't count on one from before that can't be made sure of", async () => {
    const { client } = server();
    await push.startPush(client);
    vi.resetModules();
    push = await import("./push");
    native.pushToken.mockRejectedValueOnce("no connection");
    await push.startPush(client);
    expect(push.pushing(client)).toBe(false);
  });

  it("stops here even if the homeserver can't be told, and tells it later, even after a restart", async () => {
    const { client, pushers } = server();
    await push.startPush(client);
    client.removePusher.mockRejectedValueOnce(new Error("offline"));
    await push.stopPush(client);
    expect(native.stopPushes).toHaveBeenCalledOnce();
    expect(push.pushing(client)).toBe(false);
    expect(pushers.size).toBe(1);
    vi.resetModules();
    push = await import("./push");
    await push.stopPush(client);
    expect(pushers.size).toBe(0);
    client.removePusher.mockClear();
    await push.stopPush(client);
    expect(client.removePusher).not.toHaveBeenCalled();
  });

  it("makes sure pushes are off here, whatever it remembers", async () => {
    await push.stopPush(server().client);
    expect(native.stopPushes).toHaveBeenCalledOnce();
  });

  it.each([[["off"]], [["off", "on"]], [["off", "on", "off"]]])("ends up as last asked, while being turned on: %j", async (asked) => {
    const { client, pushers } = server();
    const go = hold(client.setPusher);
    let last = push.startPush(client);
    await vi.waitFor(() => expect(client.setPusher).toHaveBeenCalled());
    for (const to of asked) last = to === "on" ? push.startPush(client) : push.stopPush(client);
    go();
    await last;
    const on = asked.at(-1) === "on";
    expect([pushers.size, push.pushing(client)]).toEqual([on ? 1 : 0, on]);
  });

  it("ends up on when turned on while being turned off", async () => {
    const { client, pushers } = server();
    await push.startPush(client);
    const go = hold(client.removePusher);
    void push.stopPush(client);
    await vi.waitFor(() => expect(client.removePusher).toHaveBeenCalled());
    const last = push.startPush(client);
    go();
    await last;
    expect([pushers.size, push.pushing(client)]).toEqual([1, true]);
  });

  it("misses nothing asked for just as it's done", async () => {
    // At each of the steps around the end of turning it on.
    for (let steps = 0; steps < 40; steps++) {
      localStorage.clear();
      vi.resetModules();
      push = await import("./push");
      const { client, pushers } = server();
      void push.startPush(client);
      for (let i = 0; i < steps; i++) await Promise.resolve();
      await push.stopPush(client);
      expect([steps, pushers.size, push.pushing(client)]).toEqual([steps, 0, false]);
    }
  });

  it("makes sure again after a request it gave up on goes through late", async () => {
    vi.useFakeTimers();
    try {
      const { client, pushers } = server();
      const go = hold(client.setPusher);
      const starting = push.startPush(client);
      await vi.advanceTimersByTimeAsync(20_000);
      await starting;
      expect(push.pushing(client)).toBe(false);
      await push.stopPush(client);
      expect(pushers.size).toBe(0);
      go();
      await vi.advanceTimersByTimeAsync(0);
      expect(localStorage.getItem("aether.push")).toBeNull();
      expect(pushers.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes sure again when that happens while another request is under way", async () => {
    vi.useFakeTimers();
    try {
      const { client, pushers } = server();
      await push.startPush(client);
      const removed = hold(client.removePusher);
      const stopped = push.stopPush(client);
      await vi.advanceTimersByTimeAsync(20_000);
      await stopped;
      // The server does as asked at once, but its answer is slow.
      let answer!: () => void;
      client.setPusher.mockImplementationOnce(async (p) => {
        pushers.set(`${p.app_id} ${p.pushkey}`, p);
        await new Promise<void>((r) => (answer = r));
      });
      const starting = push.startPush(client);
      await vi.advanceTimersByTimeAsync(0);
      removed();
      await vi.advanceTimersByTimeAsync(0);
      expect(pushers.size).toBe(0);
      answer();
      await starting;
      expect([pushers.size, push.pushing(client)]).toEqual([1, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes sure again when a late one goes through while it's being turned off", async () => {
    vi.useFakeTimers();
    try {
      const { client, pushers } = server();
      const set = hold(client.setPusher);
      const starting = push.startPush(client);
      await vi.advanceTimersByTimeAsync(20_000);
      await starting;
      let answer!: () => void;
      client.removePusher.mockImplementationOnce(async () => {
        pushers.clear();
        await new Promise<void>((r) => (answer = r));
      });
      const stopped = push.stopPush(client);
      await vi.advanceTimersByTimeAsync(0);
      set();
      await vi.advanceTimersByTimeAsync(0);
      expect(pushers.size).toBe(1);
      answer();
      await stopped;
      expect(pushers.size).toBe(0);
      expect(localStorage.getItem("aether.push")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops here at once, whatever the homeserver is still being asked", async () => {
    const { client } = server();
    const go = hold(client.setPusher);
    void push.startPush(client);
    await vi.waitFor(() => expect(client.setPusher).toHaveBeenCalled());
    const stopped = push.stopPush(client);
    expect(native.stopPushes).toHaveBeenCalledOnce();
    go();
    await stopped;
  });

  it("doesn't keep signing out waiting", async () => {
    vi.useFakeTimers();
    try {
      const { client } = server();
      await push.startPush(client);
      hold(client.removePusher);
      const done = vi.fn();
      void push.stopPushToSignOut(client).then(done);
      await vi.advanceTimersByTimeAsync(3000);
      expect(done).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
