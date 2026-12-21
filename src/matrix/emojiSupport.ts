// Which Unicode emoji versions this system can draw. A font that lacks a
// newer emoji shows it as a box (or, for a sequence, as its pieces), so
// the picker leaves out emoji newer than the system's font.

/** One emoji per version since 11, oldest first; sequences for the ".1" versions. */
const SAMPLES: [version: number, emoji: string][] = [
  [11, "🥰"],
  [12, "🥱"],
  [12.1, "🧑‍🦰"],
  [13, "🥲"],
  [13.1, "😮‍💨"],
  [14, "🫠"],
  [15, "🫨"],
  [15.1, "🙂‍↔️"],
  [16, "🫩"],
  [17, "🫪"],
  [18, "🫫"],
];

/** Whether `emoji` draws as one emoji: true, false, or null if this can't be told here. */
export type Drawable = (emoji: string) => boolean | null;

const SIZE = 32;

/**
 * A canvas check. A missing emoji falls apart into several glyphs (wider
 * than one emoji), or is drawn as a box in the text color; a color emoji
 * glyph looks the same whatever the text color. Where even an old emoji
 * isn't drawn in color (a monochrome emoji font), only the width counts.
 */
export function canvasDrawable(): Drawable | null {
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIZE;
    ctx = canvas.getContext("2d", { willReadFrequently: true });
  } catch {
    ctx = null;
  }
  if (!ctx) return null;
  const c = ctx;
  c.textBaseline = "top";
  c.font = `${SIZE - 8}px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
  const oneWide = c.measureText("😀").width;
  const pixels = (emoji: string, color: string) => {
    c.clearRect(0, 0, SIZE, SIZE);
    c.fillStyle = color;
    c.fillText(emoji, 0, 0);
    return c.getImageData(0, 0, SIZE, SIZE).data;
  };
  const inColor = (emoji: string) => {
    const a = pixels(emoji, "#f00");
    const b = pixels(emoji, "#00f");
    let drawn = false;
    for (let i = 0; i < a.length; i += 4) {
      if (a[i + 3]) drawn = true;
      if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) return false;
    }
    return drawn;
  };
  const colorFont = inColor("😀");
  return (emoji) => {
    if (oneWide > 0 && c.measureText(emoji).width > oneWide * 1.4) return false;
    return colorFont ? inColor(emoji) : true;
  };
}

/**
 * The newest emoji version the system draws: the last sample that draws
 * before the first that doesn't. Infinity when all do, or when it can't be
 * told (no canvas), so nothing is hidden then.
 */
export function newestDrawableVersion(drawable?: Drawable | null): number {
  // Any failure (a canvas whose pixels can't be read, say) hides nothing.
  try {
    const draws = drawable === undefined ? canvasDrawable() : drawable;
    if (!draws) return Infinity;
    let newest = 5;
    for (const [version, emoji] of SAMPLES) {
      const ok = draws(emoji);
      if (ok === null) return Infinity;
      if (!ok) return newest;
      newest = version;
    }
    return Infinity;
  } catch {
    return Infinity;
  }
}
