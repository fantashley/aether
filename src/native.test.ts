import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  openUrl: vi.fn(async (_: string) => {}),
  invoke: vi.fn(async (..._: unknown[]): Promise<unknown> => true),
  confirm: vi.fn(async () => false),
  send: vi.fn(),
  removeActive: vi.fn(async () => {}),
  tap: null as ((n: unknown) => void) | null,
}));
vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), isTauri: () => true, invoke: tauri.invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: tauri.openUrl }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: tauri.confirm, message: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ removeActive: tauri.removeActive, onAction: async (f: (n: unknown) => void) => void (tauri.tap = f) }));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: async () => null,
  onOpenUrl: async () => {},
}));

import { confirmAction, deviceName, nativeNotifications, saveFile, setUpNative } from "./native";
import { captureOAuthCallback, nativeAdapter } from "./matrix/oauth";

// As the plugin's own stand-in works: it sends what it's given, and keeps the
// answer by setting window.Notification.permission, whatever that is by then.
window.Notification = Object.assign(
  function (title: string, options: object) {
    tauri.send({ ...options, title });
  },
  {
    permission: "default",
    requestPermission: async () => {
      (window.Notification as { permission: string }).permission = "granted";
      return "granted";
    },
  },
) as unknown as typeof Notification;
const PluginNotification = window.Notification;
setUpNative(() => false);

const link = (href: string, extra: Partial<HTMLAnchorElement> = {}) => Object.assign(document.createElement("a"), { href, ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  document.body.replaceChildren();
});

describe("in the app", () => {
  it("opens links in the browser", () => {
    const a = link("https://example.org/page");
    document.body.append(a);
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    a.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(tauri.openUrl).toHaveBeenCalledExactlyOnceWith("https://example.org/page");
  });

  it("never opens an address of another kind", () => {
    link("file:///etc/passwd").click();
    link("smb://host/share").click();
    expect(tauri.openUrl).not.toHaveBeenCalled();
  });

  it("saves a file with its bytes and name, and says whether it did", async () => {
    expect(await saveFile(new Blob(["hi"]), "café/☕.txt")).toBe(true);
    const [command, bytes, options] = tauri.invoke.mock.calls[0];
    expect(command).toBe("plugin:aether|save_file");
    expect([...(bytes as Uint8Array)]).toEqual([104, 105]);
    expect(options).toEqual({ headers: { name: "caf%C3%A9%2F%E2%98%95.txt" } });
    tauri.invoke.mockResolvedValueOnce(false);
    expect(await saveFile(new Blob(["hi"]), "a.txt")).toBe(false);
    tauri.invoke.mockRejectedValueOnce("Couldn't save the file: disk full");
    await expect(saveFile(new Blob(["hi"]), "a.txt")).rejects.toMatch("disk full");
  });

  it("waits for the answer before going ahead", async () => {
    expect(await confirmAction("Sure?")).toBe(false);
  });

  it("remembers that notifications were allowed", async () => {
    expect(Notification.permission).toBe("default");
    expect(await Notification.requestPermission()).toBe("granted");
    expect(Notification.permission).toBe("granted");
  });

  describe("on a phone", () => {
    beforeEach(() => {
      window.Notification = PluginNotification;
      nativeNotifications(true);
    });

    it("replaces and closes notifications by tag", () => {
      const first = new Notification("Room", { body: "1", tag: "!r" });
      first.onclose = vi.fn();
      const second = new Notification("Room", { body: "2", tag: "!r" });
      expect(tauri.send.mock.calls[1][0]).toMatchObject({ title: "Room", body: "2" });
      expect(tauri.send.mock.calls[0][0].id).toBe(tauri.send.mock.calls[1][0].id);
      expect(first.onclose).toHaveBeenCalledTimes(1);
      first.close(); // Already replaced: must not take the newer one away.
      expect(tauri.removeActive).not.toHaveBeenCalled();
      second.close();
      expect(tauri.removeActive).toHaveBeenCalledTimes(1);
    });

    it("is done with a closed one when the next comes", () => {
      const first = new Notification("Room", { tag: "!r" });
      first.onclose = vi.fn();
      first.close();
      new Notification("Room", { tag: "!r" });
      expect(first.onclose).toHaveBeenCalledTimes(1);
      const [one, two] = tauri.send.mock.calls.map(([sent]) => sent.id);
      expect(one).not.toBe(two);
    });

    it("lets go of the one longest unchanged", () => {
      const rooms = Array.from({ length: 100 }, (_, i) => new Notification("Room", { tag: `!${i}` }));
      const renewed = new Notification("Room", { tag: "!0" });
      renewed.onclose = vi.fn();
      rooms[1].onclose = vi.fn();
      new Notification("Room", { tag: "!new" });
      expect(renewed.onclose).not.toHaveBeenCalled();
      expect(rooms[1].onclose).toHaveBeenCalledTimes(1);
    });

    it("doesn't open one that was dismissed", () => {
      const n = new Notification("Room", { tag: "!r" });
      n.onclick = vi.fn();
      n.onclose = vi.fn();
      tauri.tap!({ actionId: "dismiss", notification: { id: tauri.send.mock.calls[0][0].id } });
      expect(n.onclick).not.toHaveBeenCalled();
      expect(n.onclose).toHaveBeenCalledTimes(1);
    });
  });

  describe("on a computer", () => {
    beforeEach(() => {
      window.Notification = PluginNotification;
      nativeNotifications(false);
    });

    it("opens what the clicked notification is about, though a newer has its tag", () => {
      const threads = ["$one", "$two"].map((body) => {
        const n = new Notification("Room", { body, tag: "!r" });
        n.onclick = vi.fn();
        return n;
      });
      const [one, two] = tauri.send.mock.calls.map(([sent]) => sent.id);
      expect(one).not.toBe(two);
      tauri.tap!({ actionId: "tap", notification: { id: one } });
      expect(threads[0].onclick).toHaveBeenCalledTimes(1);
      expect(threads[1].onclick).not.toHaveBeenCalled();
    });

    it("lets go of old ones", () => {
      const first = new Notification("Room", { tag: "!r" });
      first.onclose = vi.fn();
      for (let i = 0; i < 100; i++) new Notification("Room", { tag: "!r" });
      expect(first.onclose).toHaveBeenCalledTimes(1);
    });
  });

  it("signs in through its own address", () => {
    const uri = nativeAdapter.redirectUri("abc");
    expect(uri).toBe("com.fantashley.aether:/?oauth_callback=abc");
    const reg = nativeAdapter.registration(uri);
    const host = new URL(reg.client_uri).hostname.split(".").reverse().join(".");
    expect(uri.startsWith(`${host}.`)).toBe(true);
    // What the app is reloaded with must read as that same address.
    history.replaceState(null, "", "/?oauth_callback=abc#code=c&state=s");
    const back = captureOAuthCallback(true)!;
    expect(back.url).toBe(uri);
    expect(back.params.get("code")).toBe("c");
  });

  it("names the device after what it runs on", () => {
    const on = (userAgent: string, maxTouchPoints = 0) => deviceName(true, { userAgent, maxTouchPoints });
    expect(on("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("Aether (Mac)");
    expect(on("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5)).toBe("Aether (iPad)");
    expect(on("Mozilla/5.0 (Linux; Android 16)", 5)).toBe("Aether (Android)");
    expect(deviceName(false)).toBe("Aether (web)");
  });
});
