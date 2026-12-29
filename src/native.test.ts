import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  openUrl: vi.fn(async (_: string) => {}),
  invoke: vi.fn(async (..._: unknown[]): Promise<unknown> => true),
  confirm: vi.fn(async () => false),
  send: vi.fn(),
  removeActive: vi.fn(async (..._: unknown[]) => {}),
  badge: vi.fn(async (_?: number) => {}),
  tap: null as ((n: unknown) => void) | null,
}));
vi.mock("@tauri-apps/api/core", async (real) => ({ ...(await real<object>()), isTauri: () => true, invoke: tauri.invoke }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: tauri.openUrl }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: tauri.badge }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: tauri.confirm, message: vi.fn() }));
vi.mock("@tauri-apps/plugin-notification", () => ({ removeActive: tauri.removeActive, onAction: async (f: (n: unknown) => void) => void (tauri.tap = f) }));
vi.mock("@tauri-apps/plugin-deep-link", () => ({
  getCurrent: async () => null,
  onOpenUrl: async () => {},
}));

import { badgeIcon, confirmAction, deviceName, goBack, nativeNotifications, onNotificationTap, saveFile, setUpNative } from "./native";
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

  it("counts on the app's icon, one change at a time, and ends at the last", async () => {
    let done!: () => void;
    tauri.badge.mockImplementationOnce(() => new Promise((r) => (done = r)));
    badgeIcon(3);
    badgeIcon(4);
    badgeIcon(0);
    expect(tauri.badge.mock.calls).toEqual([[3]]);
    done();
    await vi.waitFor(() => expect(tauri.badge.mock.calls).toEqual([[3], [undefined]]));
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

describe("a tap on a push on iOS", () => {
  const start = () => {
    window.Notification = PluginNotification;
    nativeNotifications(true, false, true);
  };
  const tell = () => (window as unknown as { aetherTapped(): void }).aetherTapped();
  const settle = () => new Promise((r) => setTimeout(r));
  afterEach(() => tauri.invoke.mockImplementation(async () => true));

  it("opens what it's about, once someone is signed in", async () => {
    // As Push.swift keeps it, until it's asked for.
    let about: string | null = JSON.stringify({ target: { roomId: "!r", eventId: "$e" }, tag: "t" });
    tauri.invoke.mockImplementation(async () => {
      const answer = { id: null, about };
      about = null;
      return answer;
    });
    start();
    tell();
    await settle();
    expect(about).not.toBeNull();
    const open = vi.fn();
    const stop = onNotificationTap("@me:hs", open);
    await settle();
    expect(open).toHaveBeenCalledExactlyOnceWith({ roomId: "!r", eventId: "$e" }, "t");
    tell();
    await settle();
    expect(open).toHaveBeenCalledOnce();
    stop();
  });
});

describe("goBack", () => {
  const show = (html: string) => void (document.body.innerHTML = html);
  const escapes = () => {
    const at: (Element | null)[] = [];
    const on = (e: KeyboardEvent) => e.key === "Escape" && at.push(e.target as Element);
    window.addEventListener("keydown", on);
    return { at, stop: () => window.removeEventListener("keydown", on) };
  };

  it("sends Escape to what's on top, and stays in the conversation", () => {
    show('<button class="back-btn"></button><aside role="dialog" id="under"></aside><div role="dialog" id="top"></div>');
    const back = vi.fn();
    document.querySelector(".back-btn")!.addEventListener("click", back);
    const { at, stop } = escapes();
    expect(goBack()).toBe(true);
    stop();
    expect(at).toEqual([document.getElementById("top")]);
    expect(back).not.toHaveBeenCalled();
  });

  it("sends it to what has focus there", () => {
    show('<div role="dialog"><input id="in"></div>');
    document.getElementById("in")!.focus();
    const { at, stop } = escapes();
    expect(goBack()).toBe(true);
    stop();
    expect(at).toEqual([document.getElementById("in")]);
  });

  it("cancels an edit or reply before leaving the conversation", () => {
    show('<button class="back-btn"></button><textarea></textarea>');
    const back = vi.fn();
    document.querySelector(".back-btn")!.addEventListener("click", back);
    const box = document.querySelector("textarea")!;
    box.focus();
    box.addEventListener("keydown", (e) => e.preventDefault(), { once: true });
    expect(goBack()).toBe(true);
    expect(back).not.toHaveBeenCalled();
    expect(goBack()).toBe(true);
    expect(back).toHaveBeenCalledOnce();
  });

  it("leaves a call on screen before the conversation under it", () => {
    show('<button class="back-btn"></button><section class="call-window" data-shown="true"><header class="call-head"><button></button></header></section>');
    const hide = vi.fn();
    document.querySelector(".call-head button")!.addEventListener("click", hide);
    expect(goBack()).toBe(true);
    expect(hide).toHaveBeenCalledOnce();
  });

  it("has nothing to go back from in the list, or beside it", () => {
    show("");
    expect(goBack()).toBe(false);
    show('<button class="back-btn" style="display: none"></button>');
    expect(goBack()).toBe(false);
  });
});

it("gives Android the text where it shows it, and Aether's icon", async () => {
  window.Notification = PluginNotification;
  nativeNotifications(true, true);
  new Notification("Harbour", { body: "Bob: hello" });
  await vi.waitFor(() =>
    expect(tauri.invoke).toHaveBeenLastCalledWith("plugin:notification|notify", {
      options: expect.objectContaining({ title: "Harbour", body: "Bob: hello", largeBody: "Bob: hello", icon: "ic_notification" }),
    }),
  );
});

describe("a tap on Android", () => {
  // As AetherPlugin.kt keeps them, whatever becomes of the page.
  let kept: Map<number, string>;
  let tapped: number | null;
  let slow: (() => void)[] | null;
  /** What's up, oldest first. */
  let up: { id: number; body?: string }[];
  const about = (roomId: string, eventId?: string) => ({ userId: "@me:hs", target: { roomId, eventId } });
  const start = () => {
    window.Notification = PluginNotification;
    nativeNotifications(true, true);
  };
  const settle = () => new Promise((r) => setTimeout(r));
  const notify = async (roomId: string, eventId?: string): Promise<number> => {
    new Notification("Room", { tag: roomId, data: about(roomId, eventId) });
    await settle();
    return up.at(-1)!.id;
  };
  const next = async () => {
    slow!.shift()!();
    await settle();
  };
  const bodies = () => up.map((n) => n.body);
  beforeEach(() => {
    kept = new Map();
    tapped = null;
    slow = null;
    up = [];
    tauri.removeActive.mockImplementation(async (...[gone]: unknown[]) => void (up = up.filter((n) => !(gone as { id: number }[]).some((g) => g.id === n.id))));
    tauri.invoke.mockImplementation(async (command, args) => {
      const { id, about, options } = (args ?? {}) as { id: number; about: string; options: { id: number; body?: string } };
      if (slow && command !== "plugin:aether|take_tapped") await new Promise<void>((r) => slow!.push(r));
      if (command === "plugin:aether|note_notified") kept.set(id, about);
      else if (command === "plugin:notification|notify") up.push(options);
      else if (command === "plugin:aether|take_tapped") {
        const answer = { id: tapped, about: kept.get(tapped!) ?? null };
        kept.delete(tapped!);
        tapped = null;
        return answer;
      }
    });
    start();
  });
  afterEach(() => {
    tauri.invoke.mockImplementation(async () => true);
    tauri.removeActive.mockImplementation(async () => {});
  });

  it("opens what the notification was about after the app was closed, once", async () => {
    const id = await notify("!r", "$reply");
    await notify("!other");
    start(); // As a new page.
    tapped = id;
    const open = vi.fn();
    const stop = onNotificationTap("@me:hs", open);
    await settle();
    expect(open).toHaveBeenCalledExactlyOnceWith({ roomId: "!r", eventId: "$reply" });
    // Android may start the app with the same tap again.
    tapped = id;
    tauri.tap!({});
    await settle();
    expect(open).toHaveBeenCalledOnce();
    stop();
  });

  it("is kept before the notification is shown", async () => {
    slow = [];
    new Notification("Room", { body: "1", tag: "!r", data: about("!r", "$1") });
    await settle();
    expect(kept.size + up.length).toBe(0);
    await next();
    expect([kept.size, up.length]).toEqual([1, 0]);
    await next();
    expect(bodies()).toEqual(["1"]);
  });

  it("still shows one that can't be kept", async () => {
    tauri.invoke.mockRejectedValueOnce("it couldn't be kept.");
    await notify("!r");
    expect(up).toHaveLength(1);
  });

  it("keeps one up through several newer ones, and what it's about", async () => {
    new Notification("Room", { body: "1", tag: "!r", data: about("!r", "$1") });
    await settle();
    const first = up[0].id;
    slow = [];
    new Notification("Room", { body: "2", tag: "!r", data: about("!r", "$2") });
    new Notification("Room", { body: "3", tag: "!r", data: about("!r", "$3") });
    await settle();
    await next(); // The second is kept, but the third has replaced it.
    expect(bodies()).toEqual(["1"]);
    await next(); // The third is kept.
    expect(bodies()).toEqual(["1"]);
    await next(); // And up.
    expect(bodies()).toEqual(["3"]);
    expect(slow).toEqual([]);
    // Tapped just before it went.
    const open = vi.fn();
    const stop = onNotificationTap("@me:hs", open);
    tapped = first;
    tauri.tap!({});
    await settle();
    expect(open).toHaveBeenCalledExactlyOnceWith({ roomId: "!r", eventId: "$1" });
    stop();
  });

  it("closes all of a tag's, whichever is up by then", async () => {
    new Notification("Room", { body: "1", tag: "!r" });
    await settle();
    slow = [];
    new Notification("Room", { body: "2", tag: "!r" });
    await settle();
    await next(); // The second is kept, and on its way up.
    const third = new Notification("Room", { body: "3", tag: "!r" });
    third.close();
    await settle();
    expect(bodies()).toEqual([]);
    await next();
    expect(bodies()).toEqual(["2"]);
    await next();
    expect(bodies()).toEqual([]);
  });

  it("never shows one closed meanwhile, or leaves it up", async () => {
    slow = [];
    const early = new Notification("Room", { body: "1", tag: "!r" });
    await settle();
    early.close();
    await next();
    expect(bodies()).toEqual([]);
    expect(slow).toEqual([]);
    const late = new Notification("Room", { body: "2", tag: "!r" });
    await settle();
    await next();
    late.close();
    await next();
    expect(bodies()).toEqual([]);
  });

  it("waits until someone is signed in to be asked for", async () => {
    tauri.tap!({});
    await settle();
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("opens nothing of another account's", async () => {
    tapped = await notify("!r");
    start();
    const open = vi.fn();
    const stop = onNotificationTap("@you:hs", open);
    await settle();
    expect(open).not.toHaveBeenCalled();
    stop();
  });

  it("clicks one that's still known", async () => {
    const open = vi.fn();
    const stop = onNotificationTap("@me:hs", open);
    const n = new Notification("Room", { tag: "!r", data: about("!r") });
    n.onclick = vi.fn();
    await settle();
    tapped = up[0].id;
    tauri.tap!({});
    await settle();
    expect(n.onclick).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    stop();
  });
});
