import { defineConfig } from "vitest/config";
import { readFileSync } from "node:fs";
import react from "@vitejs/plugin-react";
import { ELEMENT_CALL_PATH, elementCall } from "./elementCall";
import { pdfFrame } from "./pdfFrame";

// Set by `tauri ios dev` and `tauri android dev`, so a phone can reach the dev server.
const host = process.env.TAURI_DEV_HOST || false;

const { version } = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8")) as { version: string };

export default defineConfig({
  plugins: [react(), elementCall(), pdfFrame()],
  define: {
    __ELEMENT_CALL_PATH__: JSON.stringify(ELEMENT_CALL_PATH),
    // Whether an iPhone build keeps new sign-ins' message keys in the app's file (#322): not yet, but to try it out.
    __APP_KEYS__: JSON.stringify(process.env.TAURI_ENV_PLATFORM === "ios" && process.env.AETHER_APP_KEYS === "1"),
    __APP_VERSION__: JSON.stringify(version),
    // Which build of that version: the commit on the website (flake.nix), a number in TestFlight (scripts/testflight.ts).
    __APP_BUILD__: JSON.stringify(process.env.AETHER_BUILD ?? ""),
  },
  // The iPhone's crypto package is upstream's, with a way to keep the keys in the app's file. matrix-js-sdk gets it too.
  resolve: { alias: process.env.TAURI_ENV_PLATFORM === "ios" ? { "@matrix-org/matrix-sdk-crypto-wasm": "@fantashley/matrix-sdk-crypto-wasm-bridged" } : {} },
  server: { port: 5173, strictPort: true, host, watch: { ignored: ["**/src-tauri/**"] } },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.ts"],
    restoreMocks: true,
    // Stylesheets imported as text (`?raw`) keep their text, so tests can check them.
    css: { include: [/\.css\?raw$/] },
  },
});
