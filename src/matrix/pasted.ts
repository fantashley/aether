import { isSafeImageType } from "./media";

/**
 * The files a paste carries, or none when it should paste as text. Text
 * wins where there's both, since office apps put a picture of copied text
 * beside it, unless the text only names the files (or their paths), as
 * file managers' does.
 */
export function pastedFiles(data: DataTransfer | null): File[] {
  if (!data?.files.length) return [];
  const files = Array.from(data.files);
  const names = new Set(files.map((f) => f.name));
  const lines = data.getData("text/plain").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  return lines.every((l) => names.has(l) || names.has(fileNameIn(l))) ? files : [];
}

/** The file name in an absolute path or a file: address; "" for anything else. */
function fileNameIn(line: string): string {
  if (!/^(file:\/\/|\/|[a-z]:\\)/i.test(line)) return "";
  const name = line.split(/[\\/]/).pop()!;
  if (!/^file:/i.test(line)) return name;
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/** A type without parameters, lowercased: "image/png" for "Image/PNG; x=y". */
const bareType = (type: string) => type.split(";")[0].trim().toLowerCase();

/**
 * A pasted file as an image safe to show here, or null. A blob: URL has
 * Aether's own origin, so one is never made for an SVG, which can carry
 * scripts that would run if it were opened in a tab (see media.ts).
 */
export function previewBlob(file: File): Blob | null {
  const type = bareType(file.type);
  return isSafeImageType(type) ? new Blob([file], { type }) : null;
}

/** Whether this browser lets a page read an image from the clipboard. */
export function canReadClipboard(): boolean {
  return typeof navigator.clipboard?.read === "function";
}

/**
 * The images on the clipboard, each in a format Aether shows if it comes in
 * one (the same image is often there in several). Call it straight from a click or tap: the
 * browser may ask first (on iPhone, a Paste button to tap), and only does
 * for the user's own action. Rejects if that's refused.
 */
export async function clipboardImages(): Promise<File[]> {
  const items = await navigator.clipboard.read();
  const files: File[] = [];
  for (const item of items) {
    const type = item.types.find((t) => isSafeImageType(bareType(t))) ?? item.types.find((t) => bareType(t).startsWith("image/"));
    if (!type) continue;
    const ext = bareType(type).slice("image/".length).split("+")[0];
    files.push(new File([await item.getType(type)], `image.${ext}`, { type: bareType(type) }));
  }
  return files;
}
