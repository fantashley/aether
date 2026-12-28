// Runs in the frame that shows a PDF, apart from Aether: without an origin,
// storage or network (see PdfViewer). It draws the pages near what's on
// screen, and lets go of the others.
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist/build/pdf.min.mjs";
import type { FromFrame, ToFrame } from "./protocol";

const tell = (m: FromFrame) => parent.postMessage(m, "*");
const GAP = 12;
/** The most pixels a page is drawn with: more, and phones refuse or run out of memory. */
const MAX_PIXELS = 12_000_000;

let pdf: PDFDocumentProxy | null = null;
let zoom = 1;
const pages: { box: HTMLElement; width: number; height: number; near: boolean; task?: RenderTask; drawn?: number }[] = [];

function layOut() {
  const room = Math.max(100, document.documentElement.clientWidth - 2 * GAP);
  for (const p of pages) {
    const width = Math.min(room, p.width * 1.6) * zoom;
    p.box.style.width = `${width}px`;
    p.box.style.height = `${(width * p.height) / p.width}px`;
  }
}

async function draw(n: number) {
  const p = pages[n];
  const width = p.box.clientWidth;
  if (!pdf || !p.near || p.drawn === width) return;
  p.task?.cancel();
  p.drawn = width;
  try {
    const page = await pdf.getPage(n + 1);
    if (!p.near || p.drawn !== width) return;
    const base = page.getViewport({ scale: 1 });
    const most = Math.sqrt(MAX_PIXELS / (base.width * base.height));
    const viewport = page.getViewport({ scale: Math.min(most, (width / base.width) * Math.min(devicePixelRatio, 3)) });
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    p.task = page.render({ canvas, viewport });
    await p.task.promise;
    if (p.near && p.drawn === width) p.box.replaceChildren(canvas);
  } catch {
    // Canceled for another size, or a page that's damaged: it stays blank.
  }
}

const near = new IntersectionObserver(
  (seen) => {
    for (const { target, isIntersecting } of seen) {
      const n = pages.findIndex((p) => p.box === target);
      if (n < 0) continue;
      const p = pages[n];
      p.near = isIntersecting;
      if (isIntersecting) void draw(n);
      else {
        p.task?.cancel();
        p.drawn = undefined;
        p.box.replaceChildren();
      }
    }
  },
  { rootMargin: "100% 0px" },
);

let at = 0;
function sayPage() {
  const middle = innerHeight / 2;
  const n = pages.findIndex((p) => p.box.getBoundingClientRect().bottom + GAP > middle);
  const page = (n < 0 ? pages.length - 1 : n) + 1;
  if (page && page !== at) tell({ type: "page", page: (at = page) });
}

/** Lay the pages out again, keeping the same place in the document in the middle. */
let redraw: number | undefined;
function again() {
  const root = document.documentElement;
  const x = (root.scrollLeft + root.clientWidth / 2) / root.scrollWidth;
  const y = (root.scrollTop + root.clientHeight / 2) / root.scrollHeight;
  layOut();
  root.scrollTo(x * root.scrollWidth - root.clientWidth / 2, y * root.scrollHeight - root.clientHeight / 2);
  clearTimeout(redraw);
  redraw = window.setTimeout(() => pages.forEach((_, n) => void draw(n)), 150);
}

async function open(data: ArrayBuffer, worker: string) {
  const address = URL.createObjectURL(new Blob([worker], { type: "text/javascript" }));
  GlobalWorkerOptions.workerPort = new Worker(address);
  try {
    pdf = await getDocument({ data, enableXfa: false, stopAtErrors: false }).promise;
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
    for (let n = 2; n <= pdf.numPages; n++) {
      const v = (await pdf.getPage(n)).getViewport({ scale: 1 });
      const p = pages[n - 1];
      if (v.width === p.width && v.height === p.height) continue;
      Object.assign(p, { width: v.width, height: v.height, drawn: undefined });
      again();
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
  }
});
addEventListener("scroll", sayPage, { passive: true });
addEventListener("resize", again);
addEventListener("keydown", (e) => {
  if (e.key === "Escape") tell({ type: "close" });
});
tell({ type: "ready" });
