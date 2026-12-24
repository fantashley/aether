// Element Call, the app that calls run in, served next to Aether: its built
// files go into the site under a folder named after its version, unchanged.
import { cpSync, createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "node_modules/@element-hq/element-call-embedded");
const { version } = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8")) as { version: string };
const FILES = join(PACKAGE, "dist");

/**
 * Where it's served. A new version gets a new address, so its page, which
 * names its files by content, never comes from a cache of the last one's.
 */
export const ELEMENT_CALL_PATH = `/element-call/${version}/`;

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function elementCall(): Plugin {
  let outDir = "dist";
  return {
    name: "element-call",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split(/[?#]/)[0]; // Its files have plain names.
        if (!path.startsWith(ELEMENT_CALL_PATH)) return next();
        const file = normalize(join(FILES, path.slice(ELEMENT_CALL_PATH.length) || "index.html"));
        if (!file.startsWith(FILES + sep) || !existsSync(file) || !statSync(file).isFile()) {
          res.statusCode = 404;
          return void res.end();
        }
        res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
        createReadStream(file).pipe(res);
      });
    },
    writeBundle() {
      const to = join(outDir, ELEMENT_CALL_PATH);
      // Its source maps are twice its size, and only for debugging it.
      cpSync(FILES, to, { recursive: true, filter: (from) => !from.endsWith(".map") });
      cpSync(join(PACKAGE, "LICENSE-AGPL-3.0"), join(to, "LICENSE"));
    },
  };
}
