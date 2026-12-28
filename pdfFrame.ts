// PDF.js, as the frame that shows a PDF loads it (src/pdf/frame.ts): that
// frame has no origin, so it can load plain scripts only, not modules.
// `virtual:pdf-frame` gives the addresses of the two, built when first asked for,
// and of what else PDF.js needs.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "vite";

const ID = "virtual:pdf-frame";
const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = {
  frame: join(HERE, "src/pdf/frame.ts"),
  worker: join(HERE, "node_modules/pdfjs-dist/legacy/build/pdf.worker.min.mjs"), // (Legacy: for browsers a few years old.)
};

// What PDF.js needs for some PDFs only: character maps, the standard fonts and
// image decoders. The frame is given all of them for any PDF, in one file: asked
// for one by one, they'd tell the server something of what's in it.
const PDFJS = join(HERE, "node_modules/pdfjs-dist");
const EXTRAS = { cmaps: /\.bcmap$/, standard_fonts: /\.(pfb|ttf)$/, wasm: /^(openjpeg|jbig2)\.wasm$/ };

/** The length of a list of names and sizes, that list, and then the files one after another. */
function extras(): Buffer {
  const files = Object.entries(EXTRAS).flatMap(([dir, which]) =>
    readdirSync(join(PDFJS, dir))
      .filter((file) => which.test(file))
      .sort()
      .map((file) => ({ name: `${dir}/${file}`, data: readFileSync(join(PDFJS, dir, file)) })),
  );
  const list = Buffer.from(JSON.stringify(files.map((f) => [f.name, f.data.length])));
  const length = Buffer.alloc(4);
  length.writeUInt32LE(list.length);
  return Buffer.concat([length, list, ...files.map((f) => f.data)]);
}

function licenses(): string {
  const files = [join(PDFJS, "LICENSE"), ...Object.keys(EXTRAS).flatMap((dir) => readdirSync(join(PDFJS, dir)).filter((f) => f.startsWith("LICENSE")).map((f) => join(PDFJS, dir, f)))];
  return files.map((f) => `${relative(PDFJS, f)}\n\n${readFileSync(f, "utf8")}`).join("\n\n");
}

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
  const served = new Map<string, string | Buffer>();
  return {
    name: "pdf-frame",
    configResolved(config) {
      serving = config.command === "serve";
    },
    resolveId: (id) => (id === ID ? `\0${ID}` : null),
    async load(id) {
      if (id !== `\0${ID}`) return null;
      // Tests have no use for them, and they take a while to build.
      if (process.env.VITEST) return `export const frameUrl = "/pdf/frame.js", workerUrl = "/pdf/worker.js", extrasUrl = "/pdf/extras.bin";`;
      const urls = await Promise.all(
        ["frame", "worker", "extras"].map(async (name) => {
          const [source, type] = name === "extras" ? [extras(), "bin"] : [await plainScript(name, SCRIPTS[name as keyof typeof SCRIPTS]), "js"];
          if (!serving) return `export const ${name}Url = import.meta.ROLLUP_FILE_URL_${this.emitFile({ type: "asset", name: `pdf-${name}.${type}`, source })};`;
          const path = `/pdf/${name}-${createHash("sha256").update(source).digest("hex").slice(0, 8)}.${type}`;
          served.set(path, source);
          return `export const ${name}Url = ${JSON.stringify(path)};`;
        }),
      );
      if (!serving) this.emitFile({ type: "asset", name: "pdf-licenses.txt", source: licenses() });
      return urls.join("\n");
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const path = (req.url ?? "").split("?")[0];
        const source = served.get(path);
        if (source === undefined) return next();
        res.setHeader("Content-Type", path.endsWith(".js") ? "text/javascript" : "application/octet-stream");
        res.end(source);
      });
    },
  };
}
