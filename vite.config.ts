import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { ELEMENT_CALL_PATH, elementCall } from "./elementCall";
import { pdfFrame } from "./pdfFrame";

// Set by `tauri ios dev` and `tauri android dev`, so a phone can reach the dev server.
const host = process.env.TAURI_DEV_HOST || false;

export default defineConfig({
  plugins: [react(), elementCall(), pdfFrame()],
  define: { __ELEMENT_CALL_PATH__: JSON.stringify(ELEMENT_CALL_PATH) },
  server: { port: 5173, strictPort: true, host, watch: { ignored: ["**/src-tauri/**"] } },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    restoreMocks: true,
    // Stylesheets imported as text (`?raw`) keep their text, so tests can check them.
    css: { include: [/\.css\?raw$/] },
  },
});
