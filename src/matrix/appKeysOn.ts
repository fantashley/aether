import { isIOSApp } from "../native";

declare const __APP_KEYS__: boolean;

/** Whether new sign-ins here keep their message keys in the app's file (appKeys.ts). Off, but for builds that try it out: see #322. */
export const appKeysOn = (): boolean => __APP_KEYS__ && isIOSApp;
