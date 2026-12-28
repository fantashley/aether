// Set by vite.config.ts.
declare const __APP_VERSION__: string;
declare const __APP_BUILD__: string;

/** Aether's version: package.json's. */
export const VERSION = __APP_VERSION__;
/** Which build of that version this is, where that's known. */
export const BUILD = __APP_BUILD__;
