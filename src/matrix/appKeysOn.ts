import { isIOSApp } from "../native";

declare const __APP_KEYS__: boolean;

/** Whether new sign-ins here keep their message keys in the app's file (appKeys.ts). Off, but for builds that try it out: see #322. */
export const appKeysOn = (on = __APP_KEYS__ && isIOSApp): boolean =>
  // Without these, before iOS 15.4, encryption doesn't run at all (crypto.ts canOwnDevices).
  on && !!navigator.locks && typeof BroadcastChannel !== "undefined";
