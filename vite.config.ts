import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: true },
  test: {
    environment: "jsdom",
    include: ["src/**/*.test.{ts,tsx}"],
    restoreMocks: true,
    // Stylesheets imported as text (`?raw`) keep their text, so tests can check them.
    css: { include: [/\.css\?raw$/] },
  },
});
