/** What Aether and the frame that shows a PDF tell each other. The PDF is someone else's: take what comes from the frame as such. */
export type ToFrame =
  | { type: "open"; pdf: ArrayBuffer; worker: string }
  /** A multiple of the width that fits. */
  | { type: "zoom"; zoom: number }
  /** What `need` asked for, or null if it can't be had. */
  | { type: "file"; file: string; data: ArrayBuffer | null };

export type FromFrame =
  | { type: "ready" }
  | { type: "opened"; pages: number }
  | { type: "page"; page: number }
  | { type: "failed"; why: "password" | "damaged" | "start" }
  /** One of PDF.js's own files, which some PDFs need. */
  | { type: "need"; file: string }
  /** Escape, pressed in the frame. */
  | { type: "close" };

/** The files the frame may ask for: PDF.js's own, never an address of its choosing. */
export const EXTRA = /^(cmaps\/[\w-]+\.bcmap|standard_fonts\/[\w-]+\.(pfb|ttf)|wasm\/(openjpeg|jbig2)\.wasm)$/;

const whole = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

export function fromFrame(v: unknown): FromFrame | null {
  if (!v || typeof v !== "object") return null;
  const m = v as Record<string, unknown>;
  switch (m.type) {
    case "ready":
    case "close":
      return { type: m.type };
    case "opened":
      return whole(m.pages) ? { type: "opened", pages: m.pages } : null;
    case "page":
      return whole(m.page) ? { type: "page", page: m.page } : null;
    case "failed":
      return { type: "failed", why: m.why === "password" || m.why === "start" ? m.why : "damaged" };
    case "need":
      return typeof m.file === "string" && EXTRA.test(m.file) ? { type: "need", file: m.file } : null;
    default:
      return null;
  }
}
