// What the desktop and mobile apps (src-tauri) do differently from a browser
// tab. Everything here is inert, or does the browser's usual thing, on the web.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { confirm as nativeConfirm, message } from "@tauri-apps/plugin-dialog";
import { onAction, removeActive } from "@tauri-apps/plugin-notification";
import { openUrl } from "@tauri-apps/plugin-opener";
import { getCurrentWindow } from "@tauri-apps/api/window";

/** Whether this is the desktop or mobile app. */
export const isNative = isTauri();

/** Whether this is the app on a phone or tablet. */
export const isMobileApp = /\((Android|iPhone|iPad)\)$/.test(deviceName());

/** Whether this is the app on an iPhone or iPad, which Apple's push service can reach while it isn't open. */
export const isIOSApp = isMobileApp && deviceName() !== "Aether (Android)";

/** The app's own address scheme: its identifier, as in tauri.conf.json. */
export const APP_SCHEME = "com.fantashley.aether";

/** What this device is called in your list of devices. */
export function deviceName(native = isNative, nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> = navigator): string {
  if (!native) return "Aether (web)";
  const ua = nav.userAgent;
  if (/Android/.test(ua)) return "Aether (Android)";
  if (/iPhone|iPod/.test(ua)) return "Aether (iPhone)";
  // An iPad says it's a Mac, but no Mac has a touch screen.
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && nav.maxTouchPoints > 1)) return "Aether (iPad)";
  if (/Macintosh/.test(ua)) return "Aether (Mac)";
  if (/Windows/.test(ua)) return "Aether (Windows)";
  return "Aether (Linux)";
}

/**
 * Ask before doing something. Never call window.confirm directly: in the app
 * it's replaced with one that returns a promise, which always counts as yes.
 */
export async function confirmAction(text: string, okLabel = "OK"): Promise<boolean> {
  return isNative ? nativeConfirm(text, { title: "Aether", kind: "warning", okLabel }) : window.confirm(text);
}

const report = (err: unknown) => void message(err instanceof Error ? err.message : String(err), { title: "Aether", kind: "error" });

/**
 * Save a file from the app, asking where: the web view doesn't download any.
 * Says whether it was saved, or that was canceled.
 */
export async function saveFile(file: Blob, name: string): Promise<boolean> {
  return invoke<boolean>("plugin:aether|save_file", new Uint8Array(await file.arrayBuffer()), { headers: { name: encodeURIComponent(name) } });
}

/** Have a phone's clock, icons and buttons over the page suit its theme. */
export function matchTheme(dark: boolean, background: string) {
  if (isMobileApp) invoke("plugin:aether|match_theme", { dark, background }).catch(() => {});
}

/** The count the app's icon has or is being given, and the one it's to have. It may have one from before the page was loaded again. */
const badge = { shown: -1, wanted: 0 };
let badging = false;

/**
 * Put a count on the app's icon, or take it off at 0. Computers only: a phone's
 * would go out of date while the app isn't open. Windows doesn't show one.
 */
export function badgeIcon(count: number) {
  badge.wanted = count;
  if (isNative && !isMobileApp && !badging) void setBadge();
}

/** One at a time: Tauri may carry out two at once in either order. */
async function setBadge() {
  badging = true;
  while (badge.shown !== badge.wanted) {
    const count = (badge.shown = badge.wanted);
    await getCurrentWindow().setBadgeCount(count || undefined).catch(() => {});
  }
  badging = false;
}

/** A tap to feel, on a phone. */
export function nativeHaptic() {
  invoke("plugin:aether|haptic").catch(() => {});
}

/** The app's web view doesn't open new tabs: open links in the browser. */
function takeOverLinks() {
  document.addEventListener("click", (e) => {
    if (e.defaultPrevented) return;
    const a = (e.target as Element | null)?.closest?.("a");
    if (!a?.href || !/^(https?|mailto|matrix):$/.test(a.protocol) || a.origin === location.origin) return;
    e.preventDefault();
    openUrl(a.href).catch(report);
  });
}

/**
 * Bring browser sign-in back into the app: the issuer opens the app's own
 * address, which becomes the page load that main.tsx finishes sign-in from.
 * Anything can open that address, so `expected` says whether one is the answer
 * to the sign-in under way; any other is ignored, and that sign-in goes on.
 */
function returnFromSignIn(urls: string[] | null, expected: (url: string) => boolean) {
  const url = urls?.find(expected);
  if (url) location.replace(`/${url.slice(url.indexOf("?"))}`);
}

/** What a notification opens, and for whom. */
export interface NotifiedAbout {
  userId: string | null;
  target: { roomId: string; eventId?: string };
  /** The push's, on iOS: see src/matrix/push.ts. */
  tag?: string | null;
}

/** Who is signed in, and how to open what a tapped notification is about. */
let opener: { userId: string | null; open(target: NotifiedAbout["target"], tag?: string | null): void } | null = null;
/** Open what the last tapped notification is about: any on Android, a push on iOS. */
let openTapped = async () => {};

/**
 * Open what notifications from before the app last started are about, when
 * tapped, even if that's what started it. Until the returned function is called.
 */
export function onNotificationTap(userId: string | null, open: (target: NotifiedAbout["target"], tag?: string | null) => void): () => void {
  const mine = (opener = { userId, open });
  openTapped().catch(() => {});
  return () => {
    if (opener === mine) opener = null;
  };
}

/** Turn on pushes, and say where to send them. `sandbox`: through Apple's server for development. `turn`: for saveRoomNames. Offline, it may wait for a connection. */
export const pushToken = () => invoke<{ token: string; sandbox: boolean; turn: number }>("plugin:aether|push_token");

/**
 * Keep what rooms are called, by ID, for the pushes with this tag to say.
 * Refused once pushes have been turned off since `turn`, or after one with a
 * higher `order`: calls may be carried out in any order.
 */
export const saveRoomNames = (names: { turn: number; order: number; tag: string; names: Record<string, string> }) => invoke<void>("plugin:aether|save_room_names", names);

/** Turn off pushes, take down those that are up, and forget what rooms are called. */
export const stopPushes = () => invoke<void>("plugin:aether|stop_push");

/** The pushes that are up, and which message each is about. */
export const shownPushes = () => invoke<{ id: string; roomId: string; eventId: string | null; tag: string | null }[]>("plugin:aether|pushed");

/** Whether the person allows notifications now, which they may have changed in the system's settings since the app started. */
export const notificationsAllowed = async () => (await invoke<boolean | null>("plugin:notification|is_permission_granted")) === true;

/** Take down pushes. */
export const clearPushes = (ids: string[]) => invoke<void>("plugin:aether|clear_pushed", { ids });

/** Computers can't replace a notification: each stays up, and can be clicked, until the person clears it. Forget the oldest beyond this many. */
const MAX_SHOWN = 100;

/**
 * The notification plugin's own stand-in for Notification can't be closed or
 * clicked, which notify.ts relies on. The plugin's functions for asking and
 * sending go through window.Notification, so this keeps hold of the original
 * for them. `replaces` says whether a notification with the id of an earlier
 * one takes its place: on phones only. `android`: without `largeBody`, the
 * plugin shows an empty list there instead of the text; the icon is one of
 * the Android project's own; and what each opens is kept by AetherPlugin.kt
 * before it's shown, as Android can close the app while it stays up.
 */
export function nativeNotifications(replaces = isMobileApp, android = deviceName() === "Aether (Android)", ios = isIOSApp) {
  const plugin = window.Notification as typeof Notification & (new (title: string, options: { id: number; body?: string; largeBody?: string; icon?: string; iconColor?: string }) => unknown);
  const shown = new Map<number, AppNotification>();
  // The newest for each tag, where a newer replaces it.
  const tagged = new Map<string, AppNotification>();
  // On Android, the id of the one that's up for each tag: the newest may not be yet.
  const up = new Map<string, number>();
  // Not from 1: some from before a reload may still be up, and clicked.
  let last = Math.floor(Math.random() * 1e9);
  // On Android, one at a time, in order.
  let posting = Promise.resolve();
  const takeDown = (id: number) => void removeActive([{ id }]).catch(() => {});

  class AppNotification {
    // The plugin sets this itself, when it starts and when it has asked.
    static permission = plugin.permission;
    static requestPermission = () => plugin.requestPermission();
    onclick: (() => void) | null = null;
    onclose: (() => void) | null = null;
    private readonly id: number;
    private readonly tag?: string;
    private closed = false;

    constructor(title: string, { body, tag, data }: NotificationOptions = {}) {
      const before = replaces && tag ? tagged.get(tag) : undefined;
      // On Android, a new id: until this one is up, a tap on the one before must open what that is about.
      this.id = (!android && before?.id) || ++last;
      this.tag = tag;
      if (replaces && tag) tagged.set(tag, this);
      if (before) shown.delete(before.id); // So that this one is the newest in `shown`.
      shown.set(this.id, this);
      if (android) posting = posting.then(() => this.post(title, body, data)).catch(() => {});
      else new plugin(title, { id: this.id, body });
      before?.onclose?.();
      if (shown.size > MAX_SHOWN) shown.values().next().value?.close();
    }

    /** Show it on Android, and only then take down the one it replaces: Android may close the app at any point. */
    private async post(title: string, body: string | undefined, data: unknown) {
      // Without this a tap only opens the app, which is better than not showing it.
      await invoke("plugin:aether|note_notified", { id: this.id, about: JSON.stringify(data ?? null) }).catch(() => {});
      if (shown.get(this.id) === this) {
        // As the plugin's stand-in does, but this says when it's up.
        await invoke("plugin:notification|notify", { options: { id: this.id, title, body, largeBody: body, icon: "ic_notification", iconColor: "#6F7FD8" } });
        const older = this.tag && up.get(this.tag);
        if (this.tag) up.set(this.tag, this.id);
        if (older) takeDown(older);
      }
      // Closed meanwhile: what it was to replace, or it, may have come up since.
      if (this.closed) this.clear();
    }

    /** Take it down, or the one still up that it was to replace. */
    private clear() {
      takeDown(this.id);
      const other = this.tag && up.get(this.tag);
      if (!other) return;
      if (other !== this.id) takeDown(other);
      up.delete(this.tag!);
    }

    close() {
      if (shown.get(this.id) !== this) return;
      this.closed = true;
      shown.delete(this.id);
      if (this.tag && tagged.get(this.tag) === this) tagged.delete(this.tag);
      this.clear();
      this.onclose?.();
    }
  }
  window.Notification = AppNotification as unknown as typeof Notification;
  // The plugin doesn't say which was tapped on Android, or anything of a tap
  // that started the app: AetherPlugin.kt keeps that until it's asked for.
  if (android) {
    openTapped = async () => {
      const to = opener;
      if (!to) return; // Not signed in, or not ready: it's asked for then.
      const tapped = await invoke<{ id: number | null; about: string | null }>("plugin:aether|take_tapped");
      if (tapped.id === null) return;
      const on = shown.get(tapped.id);
      if (on?.onclick) return on.onclick();
      const about = JSON.parse(tapped.about ?? "null") as NotifiedAbout | null;
      if (about && about.userId === to.userId) to.open(about.target);
    };
    onAction(() => void openTapped().catch(() => {})).catch(() => {});
    return;
  }
  if (ios) {
    openTapped = async () => {
      const to = opener;
      if (!to) return; // As above.
      const { about } = await invoke<{ about: string | null }>("plugin:aether|take_tapped");
      if (!about) return;
      const { target, tag } = JSON.parse(about) as Omit<NotifiedAbout, "userId">;
      to.open(target, tag ?? null);
    };
    // AetherPlugin.swift calls this when one is tapped.
    Object.assign(window, { aetherTapped: () => void openTapped().catch(() => {}) });
  }
  onAction((n) => {
    const { actionId, notification } = n as { actionId?: string; notification?: { id?: number } };
    const on = shown.get(notification?.id ?? -1);
    if (actionId === "dismiss") on?.close();
    else on?.onclick?.();
  }).catch(() => {});
}

/** What Escape closes: dialogs, drawers, menus and a thread. */
const LAYERS = '[role="dialog"], [role="menu"], .thread-panel';

/**
 * Android's Back: close what's on top, as Escape does, or else leave the call
 * or conversation on screen. Says whether there was anything to go back from;
 * if not, Android puts the app away. MainActivity.kt calls this.
 */
export function goBack(): boolean {
  // Not what's under a call: it's still there, but out of reach.
  const layer = [...document.querySelectorAll<HTMLElement>(LAYERS)].filter((el) => !el.closest("[inert]")).at(-1);
  // For one that Escape doesn't close, its button that does: disabled, it stays.
  const button = layer?.querySelector<HTMLElement>("[data-back]");
  if (button) {
    button.click();
    return true;
  }
  // A call covers the conversation: what Escape would do there can't be seen.
  const call = document.querySelector<HTMLElement>('.call-window[data-shown="true"] .call-head button');
  if (!layer && call) {
    call.click();
    return true;
  }
  const focused = document.activeElement ?? document.body;
  const on = !layer || layer.contains(focused) ? focused : layer;
  // Without a layer, it may still cancel something: an edit or a reply.
  const taken = !on.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  if (taken || layer) return true;
  const back = document.querySelector<HTMLElement>(".back-btn");
  // Side by side with the list, a conversation has no way back.
  if (!back || getComputedStyle(back).display === "none") return false;
  back.click();
  return true;
}

/** Set the app up, before anything renders. `expected` says whether an address is the answer to the browser sign-in under way. */
export function setUpNative(expected: (url: string) => boolean) {
  if (!isNative) return;
  takeOverLinks();
  nativeNotifications();
  Object.assign(window, { aetherGoBack: goBack });
  void onOpenUrl((urls) => returnFromSignIn(urls, expected));
  void getCurrent().then((urls) => returnFromSignIn(urls, expected));
}
