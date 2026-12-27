// What the desktop and mobile apps (src-tauri) do differently from a browser
// tab. Everything here is inert, or does the browser's usual thing, on the web.
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrent, onOpenUrl } from "@tauri-apps/plugin-deep-link";
import { confirm as nativeConfirm, message } from "@tauri-apps/plugin-dialog";
import { onAction, removeActive } from "@tauri-apps/plugin-notification";
import { openUrl } from "@tauri-apps/plugin-opener";

/** Whether this is the desktop or mobile app. */
export const isNative = isTauri();

/** Whether this is the app on a phone or tablet. Without a push service, it only hears of messages while it's open. */
export const isMobileApp = /\((Android|iPhone|iPad)\)$/.test(deviceName());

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

/** Computers can't replace a notification: each stays up, and can be clicked, until the person clears it. Forget the oldest beyond this many. */
const MAX_SHOWN = 100;

/**
 * The notification plugin's own stand-in for Notification can't be closed or
 * clicked, which notify.ts relies on. The plugin's functions for asking and
 * sending go through window.Notification, so this keeps hold of the original
 * for them. `replaces` says whether a notification with the id of an earlier
 * one takes its place: on phones only.
 */
export function nativeNotifications(replaces = isMobileApp) {
  const plugin = window.Notification as typeof Notification & (new (title: string, options: { id: number; body?: string }) => unknown);
  const shown = new Map<number, AppNotification>();
  // The one up for each tag, where a newer replaces it.
  const tagged = new Map<string, AppNotification>();
  // Not from 1: some from before a reload may still be up, and clicked.
  let last = Math.floor(Math.random() * 1e9);

  class AppNotification {
    // The plugin sets this itself, when it starts and when it has asked.
    static permission = plugin.permission;
    static requestPermission = () => plugin.requestPermission();
    onclick: (() => void) | null = null;
    onclose: (() => void) | null = null;
    private readonly id: number;
    private readonly tag?: string;

    constructor(title: string, { body, tag }: NotificationOptions = {}) {
      const before = replaces && tag ? tagged.get(tag) : undefined;
      this.id = before?.id ?? ++last;
      this.tag = tag;
      if (replaces && tag) tagged.set(tag, this);
      shown.delete(this.id); // So that this one is the newest in `shown`.
      shown.set(this.id, this);
      new plugin(title, { id: this.id, body });
      before?.onclose?.();
      if (shown.size > MAX_SHOWN) shown.values().next().value?.close();
    }

    close() {
      if (shown.get(this.id) !== this) return;
      shown.delete(this.id);
      if (this.tag && tagged.get(this.tag) === this) tagged.delete(this.tag);
      removeActive([{ id: this.id }]).catch(() => {});
      this.onclose?.();
    }
  }
  window.Notification = AppNotification as unknown as typeof Notification;
  onAction((n) => {
    const { actionId, notification } = n as { actionId?: string; notification?: { id?: number } };
    const on = shown.get(notification?.id ?? -1);
    if (actionId === "dismiss") on?.close();
    else on?.onclick?.();
  }).catch(() => {});
}

/** Set the app up, before anything renders. `expected` says whether an address is the answer to the browser sign-in under way. */
export function setUpNative(expected: (url: string) => boolean) {
  if (!isNative) return;
  takeOverLinks();
  nativeNotifications();
  void onOpenUrl((urls) => returnFromSignIn(urls, expected));
  void getCurrent().then((urls) => returnFromSignIn(urls, expected));
}
