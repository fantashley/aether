// PDF.js, as the frame that shows a PDF loads it (src/pdf/frame.ts): that
// frame has no origin, so it can load plain scripts only, not modules.
// `virtual:pdf-frame` gives the addresses of the two, built when first asked for.
import { createHash } from "node:crypto";
import { cpSync, createReadStream, existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "vite";

const ID = "virtual:pdf-frame";
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = {
  frame: join(HERE, "src/pdf/frame.ts"),
  worker: join(HERE, "node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs"), // (Legacy: for browsers a few years old.)
};

// What PDF.js needs for some PDFs only: character maps, the standard fonts
// and image decoders. Aether fetches them for the frame, which can't.
const PDFJS = join(HERE, "node_modules/pdfjs-dist");
const { version } = JSON.parse(readFileSync(join(PDFJS, "package.json"), "utf8")) as { version: string };
const EXTRAS_PATH = `/pdfjs/${version}/`;
const EXTRAS = ["cmaps", "standard_fonts", "wasm"];
const isExtra = (file: string) => /\.(bcmap|pfb|ttf)$|^(openjpeg|jbig2)\.wasm$|^LICENSE/.test(basename(file));

async function plainScript(name: string, entry: string): Promise<string> {
  const result = await build({
    configFile: false,
    logLevel: "warn",
    publicDir: false,
    // PDF.js looks for its other files next to itself. It's given the worker, and does without the rest.
    define: { "import.meta.url": '"about:blank"' },
    build: { write: false, lib: { entry, formats: ["iife"], name: `aetherPdf_${name}`, fileName: () => `${name}.js` } },
  });
  const [{ output }] = result as { output: { type: string; code?: string }[] }[];
  const chunks = output.filter((o) => o.type === "chunk");
  if (chunks.length !== 1 || !chunks[0].code) throw new Error(`PDF ${name}: expected one script, got ${chunks.length}`);
  return chunks[0].code;
}

export function pdfFrame(): Plugin {
  let serving = false;
  let outDir = "dist";
  const served = new Map<string, string>();
  return {
    name: "pdf-frame",
    configResolved(config) {
      serving = config.command === "serve";
      outDir = resolve(config.root, config.build.outDir);
    },
    resolveId: (id) => (id === ID ? `\0${ID}` : null),
    async load(id) {
      if (id !== `\0${ID}`) return null;
      // Tests have no use for them, and they take a while to build.
      if (process.env.VITEST) return `export const frameUrl = "/pdf/frame.js", workerUrl = "/pdf/worker.js", extrasUrl = "/pdfjs/";`;
      const urls = await Promise.all(
        Object.entries(SCRIPTS).map(async ([name, entry]) => {
          const code = await plainScript(name, entry);
          if (!serving) return `export const ${name}Url = import.meta.ROLLUP_FILE_URL_${this.emitFile({ type: "asset", name: `pdf-${name}.js`, source: code })};`;
          const path = `/pdf/${name}-${createHash("sha256").update(code).digest("hex").slice(0, 8)}.js`;
          served.set(path, code);
          return `export const ${name}Url = ${JSON.stringify(path)};`;
        }),
      );
      return [...urls, `export const extrasUrl = ${JSON.stringify(EXTRAS_PATH)};`].join("\n");
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split("?")[0];
        const [dir, file, ...more] = path.startsWith(EXTRAS_PATH) ? path.slice(EXTRAS_PATH.length).split("/") : [];
        if (file && !more.length && EXTRAS.includes(dir) && isExtra(file) && existsSync(join(PDFJS, dir, file))) {
          res.setHeader("Content-Type", "application/octet-stream");
          return void createReadStream(join(PDFJS, dir, file)).pipe(res);
        }
        const code = served.get(path);
        if (code === undefined) return next();
        res.setHeader("Content-Type", "text/javascript");
        res.end(code);
      });
    },
    writeBundle() {
      const to = join(outDir, EXTRAS_PATH);
      for (const dir of EXTRAS) cpSync(join(PDFJS, dir), join(to, dir), { recursive: true, filter: (from) => from === join(PDFJS, dir) || isExtra(from) });
      cpSync(join(PDFJS, "LICENSE"), join(to, "LICENSE"));
    },
  };
}
