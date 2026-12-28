// PDF.js, as the frame that shows a PDF loads it (src/pdf/frame.ts): that
// frame has no origin, so it can load plain scripts only, not modules.
// `virtual:pdf-frame` gives the addresses of the two, built when first asked for.
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "vite";

const ID = "virtual:pdf-frame";
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = {
  frame: join(HERE, "src/pdf/frame.ts"),
  worker: join(HERE, "node_modules/pdfjs-dist/build/pdf.worker.min.mjs"),
};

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
  const served = new Map<string, string>();
  return {
    name: "pdf-frame",
    configResolved(config) {
      serving = config.command === "serve";
    },
    resolveId: (id) => (id === ID ? `\0${ID}` : null),
    async load(id) {
      if (id !== `\0${ID}`) return null;
      // Tests have no use for them, and they take a while to build.
      if (process.env.VITEST) return `export const frameUrl = "/pdf/frame.js", workerUrl = "/pdf/worker.js";`;
      const urls = await Promise.all(
        Object.entries(SCRIPTS).map(async ([name, entry]) => {
          const code = await plainScript(name, entry);
          if (!serving) return `export const ${name}Url = import.meta.ROLLUP_FILE_URL_${this.emitFile({ type: "asset", name: `pdf-${name}.js`, source: code })};`;
          const path = `/pdf/${name}-${createHash("sha256").update(code).digest("hex").slice(0, 8)}.js`;
          served.set(path, code);
          return `export const ${name}Url = ${JSON.stringify(path)};`;
        }),
      );
      return urls.join("\n");
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const code = served.get((req.url ?? "").split("?")[0]);
        if (code === undefined) return next();
        res.setHeader("Content-Type", "text/javascript");
        res.end(code);
      });
    },
  };
}
