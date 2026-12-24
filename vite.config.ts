import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { ELEMENT_CALL_PATH, elementCall } from "./elementCall";

export default defineConfig({
  plugins: [react(), elementCall()],
  define: { __ELEMENT_CALL_PATH__: JSON.stringify(ELEMENT_CALL_PATH) },
  server: { port: 5173, strictPort: true },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    restoreMocks: true,
    // Stylesheets imported as text (`?raw`) keep their text, so tests can check them.
    css: { include: [/\.css\?raw$/] },
  },
});
