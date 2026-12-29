import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MatrixClient } from "matrix-js-sdk";

const native = vi.hoisted(() => ({
  isIOSApp: true,
  deviceName: () => "Aether (iPhone)",
  pushToken: vi.fn(async () => ({ token: "dG9rZW4=", sandbox: false })),
  stopPushes: vi.fn(async () => {}),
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
        default_payload: { aps: { alert: { body: "New message" }, sound: "default" } },
      },
    });
    expect(push.pushing(client)).toBe(true);
    expect(push.pushing(server("@other:hs").client)).toBe(false);
    await push.startPush(client); // Nothing more to do.
    expect(client.setPusher).toHaveBeenCalledOnce();
  });

  it("goes through Apple's development server for a build signed for it", async () => {
    native.pushToken.mockResolvedValueOnce({ token: "dG9rZW4=", sandbox: true });
    const { client } = server();
    await push.startPush(client);
    expect(client.setPusher.mock.calls[0][0].app_id).toBe("com.fantashley.aether.ios.dev");
  });

  it("replaces an old token", async () => {
    const { client, pushers } = server();
    await push.startPush(client);
    vi.resetModules();
    push = await import("./push"); // As the app starts again.
    native.pushToken.mockResolvedValueOnce({ token: "bmV3", sandbox: false });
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

  it("stops here even if the homeserver can't be told", async () => {
    const { client } = server();
    await push.startPush(client);
    client.removePusher.mockRejectedValueOnce(new Error("offline"));
    await push.stopPush(client);
    expect(client.removePusher).toHaveBeenCalledWith("dG9rZW4=", "com.fantashley.aether.ios");
    expect(native.stopPushes).toHaveBeenCalledOnce();
    expect(push.pushing(client)).toBe(false);
  });

  it("ends up off when turned off while being turned on", async () => {
    const { client, pushers } = server();
    let answer!: () => void;
    client.setPusher.mockImplementationOnce(async (p) => {
      await new Promise<void>((r) => (answer = r));
      pushers.set(`${p.app_id} ${p.pushkey}`, p);
    });
    const starting = push.startPush(client);
    await vi.waitFor(() => expect(client.setPusher).toHaveBeenCalled());
    await push.stopPush(client);
    answer();
    await starting;
    expect(pushers.size).toBe(0);
    expect(push.pushing(client)).toBe(false);
  });

  it("ends up on when turned off and on again", async () => {
    const { client, pushers } = server();
    await push.startPush(client);
    let answer!: () => void;
    client.removePusher.mockImplementationOnce(async (pushkey, appId) => {
      await new Promise<void>((r) => (answer = r));
      pushers.delete(`${appId} ${pushkey}`);
    });
    void push.stopPush(client);
    void push.stopPush(client);
    const starting = push.startPush(client);
    await new Promise((r) => setTimeout(r));
    answer();
    await starting;
    expect(pushers.size).toBe(1);
    expect(push.pushing(client)).toBe(true);
  });
});
