import { fileURLToPath } from "node:url";
import { mergeConfig } from "vitest/config";
import base from "./vite.config.ts";

// For scripts/realKeys.ts: Aether's own code on the iPhone's crypto package,
// which matrix-js-sdk has to get too, so that is bundled as well.
const config = mergeConfig(base, {
  resolve: { alias: { "@matrix-org/matrix-sdk-crypto-wasm": fileURLToPath(new URL("node_modules/@fantashley/matrix-sdk-crypto-wasm-bridged", import.meta.url)) } },
  test: { server: { deps: { inline: [/matrix-js-sdk/] } }, testTimeout: 60_000, hookTimeout: 60_000 },
});
config.test!.include = ["src/**/*.real.ts"];
export default config;
