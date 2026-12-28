// Runs in the frame that shows a PDF, apart from Aether: without an origin,
// storage or network (see PdfViewer). It draws the pages near what's on
// screen, and lets go of the others.
import "./noWebRtc";
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist/legacy/build/pdf.min.mjs";
import type { FromFrame, ToFrame } from "./protocol";

const tell = (m: FromFrame) => parent.postMessage(m, "*");
const GAP = 12;
/** The most pixels one page is drawn with (more, and phones refuse), and that all have together at any time. */
const MAX_PIXELS = 12_000_000;
const MAX_ALL = 48_000_000;

interface Page {
  box: HTMLElement;
  width: number;
  height: number;
  near: boolean;
  task?: RenderTask;
  canvas?: HTMLCanvasElement;
  /** The width it was last drawn for, or is being. */
  drawn?: number;
}
let pdf: PDFDocumentProxy | null = null;
let zoom = 1;
const pages: Page[] = [];

function layOut() {
  const room = Math.max(100, document.documentElement.clientWidth - 2 * GAP);
  for (const p of pages) {
    const width = Math.min(room, p.width * 1.6) * zoom;
    p.box.style.width = `${width}px`;
    p.box.style.height = `${(width * p.height) / p.width}px`;
  }
}

/** Without its size, a canvas keeps its memory until it's collected, which can be late. */
function letGo(canvas?: HTMLCanvasElement) {
  if (canvas) canvas.width = canvas.height = 0;
}

const pixels = (canvas?: HTMLCanvasElement) => (canvas ? canvas.width * canvas.height : 0);

/** Clear a page. It's drawn again if it's near. */
function drop(p: Page) {
  p.task?.cancel();
  p.drawn = undefined;
  p.box.replaceChildren();
  letGo(p.canvas);
  p.canvas = undefined;
}

/**
 * Draw the pages that need it, one at a time, from the middle of the screen
 * out. Each gets an equal share of half of MAX_ALL: the other half is for the
 * one being drawn, while what it replaces still shows.
 */
let drawing = false;
async function draw() {
  for (const p of pages) if (p.task && p.drawn !== p.box.clientWidth) p.task.cancel();
  if (drawing) return;
  drawing = true;
  for (;;) {
    const middle = middlePage();
    let next = -1;
    pages.forEach((p, n) => {
      if (p.near && p.drawn !== p.box.clientWidth && (next < 0 || Math.abs(n - middle) < Math.abs(next - middle))) next = n;
    });
    if (next < 0) break;
    await drawPage(next);
  }
  drawing = false;
}

async function drawPage(n: number) {
  const p = pages[n];
  const width = (p.drawn = p.box.clientWidth);
  const wanted = () => p.near && p.drawn === width && p.box.clientWidth === width;
  const page = await pdf!.getPage(n + 1).catch(() => null);
  const canvas = document.createElement("canvas");
  try {
    if (!page) throw new Error("damaged");
    if (!wanted()) return;
    const base = page.getViewport({ scale: 1 });
    const share = Math.min(MAX_PIXELS, MAX_ALL / 2 / pages.filter((x) => x.near).length);
    const most = Math.sqrt(share / (base.width * base.height));
    const viewport = page.getViewport({ scale: Math.min(most, (width / base.width) * Math.min(devicePixelRatio, 3)) });
    const [w, h] = [Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height))];
    // Those drawn when fewer were near may have more than their share now.
    const held = () => pages.reduce((sum, x) => sum + pixels(x.canvas), 0);
    for (const x of pages) {
      if (held() + w * h <= MAX_ALL) break;
      if (pixels(x.canvas) <= share) continue;
      drop(x);
      if (x === p) p.drawn = width;
    }
    canvas.width = w;
    canvas.height = h;
    p.task = page.render({ canvas, viewport });
    await p.task.promise;
    if (!wanted()) return;
    const before = p.canvas;
    p.box.replaceChildren((p.canvas = canvas));
    letGo(before);
  } catch {
    // (Not one that was canceled, for another size or because it's out of sight.)
    if (wanted()) {
      drop(p);
      p.drawn = width;
      p.box.replaceChildren("This page can't be shown.");
    }
  } finally {
    if (p.canvas !== canvas) letGo(canvas);
    // It holds on to the canvas, and the page to what it drew with.
    p.task = undefined;
    page?.cleanup();
  }
}

const near = new IntersectionObserver(
  (seen) => {
    for (const { target, isIntersecting } of seen) {
      const n = pages.findIndex((p) => p.box === target);
      if (n < 0) continue;
      const p = pages[n];
      p.near = isIntersecting;
      if (!isIntersecting) drop(p);
    }
    draw();
  },
  { rootMargin: "100% 0px" },
);

/** The page in the middle of the screen. */
function middlePage(): number {
  const middle = innerHeight / 2;
  const n = pages.findIndex((p) => p.box.getBoundingClientRect().bottom + GAP > middle);
  return n < 0 ? pages.length - 1 : n;
}

let at = 0;
function sayPage() {
  const page = middlePage() + 1;
  if (page && page !== at) tell({ type: "page", page: (at = page) });
}

/** Lay the pages out again, keeping what's in the middle of the screen there. */
let redraw: number | undefined;
function again() {
  const p = pages[middlePage()];
  if (!p) return;
  const root = document.documentElement;
  const old = p.box.getBoundingClientRect();
  const x = (root.clientWidth / 2 - old.left) / old.width;
  const y = (innerHeight / 2 - old.top) / old.height;
  layOut();
  const now = p.box.getBoundingClientRect();
  scrollBy(now.left + x * now.width - root.clientWidth / 2, now.top + y * now.height - innerHeight / 2);
  clearTimeout(redraw);
  redraw = window.setTimeout(draw, 150);
}

/** PDF.js's own files that some PDFs need: Aether gives them all, whether this one does or not. */
let gotExtras!: (data: ArrayBuffer | null) => void;
const extras = new Promise<ArrayBuffer | null>((resolve) => (gotExtras = resolve)).then((data) => {
  const files = new Map<string, Uint8Array>();
  if (!data) return files;
  const length = new DataView(data).getUint32(0, true);
  let from = 4 + length;
  for (const [name, size] of JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, length))) as [string, number][]) {
    files.set(name, new Uint8Array(data, from, size));
    from += size;
  }
  return files;
});
const FOLDERS: Record<string, string> = { cMapUrl: "cmaps/", standardFontDataUrl: "standard_fonts/", wasmUrl: "wasm/" };
class FromAether {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const file = (await extras).get(`${FOLDERS[kind]}${filename}`);
    if (!file) throw new Error(`no ${filename}`);
    return file.slice();
  }
}

async function open(data: ArrayBuffer, worker: string) {
  try {
    const running = new Worker(URL.createObjectURL(new Blob([worker], { type: "text/javascript" })));
    running.addEventListener("error", () => !pages.length && tell({ type: "failed", why: "start" }));
    GlobalWorkerOptions.workerPort = running;
  } catch {
    return tell({ type: "failed", why: "start" });
  }
  try {
    pdf = await getDocument({
      data,
      enableXfa: false,
      stopAtErrors: false,
      useWorkerFetch: false,
      BinaryDataFactory: FromAether,
      cMapPacked: true,
      cMapUrl: FOLDERS.cMapUrl,
      standardFontDataUrl: FOLDERS.standardFontDataUrl,
      wasmUrl: FOLDERS.wasmUrl,
    }).promise;
    const first = (await pdf.getPage(1)).getViewport({ scale: 1 });
    for (let n = 1; n <= pdf.numPages; n++) {
      const box = document.createElement("div");
      box.className = "page";
      box.setAttribute("role", "img");
      box.setAttribute("aria-label", `Page ${n}`);
      pages.push({ box, width: first.width, height: first.height, near: false });
    }
    layOut();
    document.body.replaceChildren(...pages.map((p) => p.box));
    tell({ type: "opened", pages: pdf.numPages });
    sayPage();
    for (const p of pages) near.observe(p.box);
    // Most have pages of one size. For the others, put each right as it's known.
    // (A batch at a time: laying out a long one takes a while.)
    let wrong = false;
    for (let n = 2; n <= pdf.numPages; n++) {
      const v = (await pdf.getPage(n).catch(() => null))?.getViewport({ scale: 1 }); // (None: a damaged page.)
      const p = pages[n - 1];
      if (v && (v.width !== p.width || v.height !== p.height)) {
        Object.assign(p, { width: v.width, height: v.height, drawn: undefined });
        wrong = true;
      }
      if (wrong && (n % 50 === 0 || n === pdf.numPages)) {
        again();
        wrong = false;
      }
    }
  } catch (e) {
    if (!pages.length) tell({ type: "failed", why: (e as Error)?.name === "PasswordException" ? "password" : "damaged" });
  }
}

let opened = false;
addEventListener("message", (e: MessageEvent<ToFrame>) => {
  if (e.source !== parent) return;
  if (e.data.type === "open" && !opened) {
    opened = true;
    void open(e.data.pdf, e.data.worker);
  } else if (e.data.type === "zoom") {
    zoom = e.data.zoom;
    again();
  } else if (e.data.type === "extras") {
    gotExtras(e.data.data);
  }
});
addEventListener("scroll", sayPage, { passive: true });
addEventListener("resize", again);
addEventListener("keydown", (e) => {
  if (e.key === "Escape") tell({ type: "close" });
});
tell({ type: "ready" });
