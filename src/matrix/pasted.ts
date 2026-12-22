/**
 * The files a paste carries, or none when it should paste as text. Text
 * wins where there's both, since office apps put a picture of copied text
 * beside it, unless the text only names the files, as file managers' does.
 */
export function pastedFiles(data: DataTransfer | null): File[] {
  if (!data?.files.length) return [];
  const files = Array.from(data.files);
  const names = new Set(files.map((f) => f.name));
  const lines = data.getData("text/plain").split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
  return lines.every((l) => names.has(l)) ? files : [];
}

/** Whether this browser lets a page read an image from the clipboard. */
export function canReadClipboard(): boolean {
  return typeof navigator.clipboard?.read === "function";
}

/**
 * The images on the clipboard. Call it straight from a click or tap: the
 * browser may ask first (on iPhone, a Paste button to tap), and only does
 * for the user's own action. Rejects if that's refused.
 */
export async function clipboardImages(): Promise<File[]> {
  const items = await navigator.clipboard.read();
  const files: File[] = [];
  for (const item of items) {
    const type = item.types.find((t) => t.startsWith("image/"));
    if (!type) continue;
    const ext = type.slice("image/".length).split(/[+;]/)[0];
    files.push(new File([await item.getType(type)], `image.${ext}`, { type }));
  }
  return files;
}
