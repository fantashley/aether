export type Layout = "bubbles" | "compact" | "cards";

export interface Theme {
  id: string;
  name: string;
  description: string;
  scheme: "light" | "dark";
  vars: Record<string, string>;
}

const DISPLAY = `"Bricolage Grotesque Variable", ui-sans-serif, system-ui, sans-serif`;
const BODY = `"Atkinson Hyperlegible", ui-sans-serif, system-ui, sans-serif`;

export const THEMES: Theme[] = [
  {
    id: "aether",
    name: "Aether",
    description: "High-altitude dusk with an aurora glow",
    scheme: "dark",
    vars: {
      "--bg": "#151B36",
      "--bg-elev": "#10152C",
      "--surface": "#1E2550",
      "--surface-hover": "#283063",
      "--line": "rgba(156, 164, 202, 0.16)",
      "--text": "#ECEAF7",
      "--text-muted": "#9CA4CA",
      "--accent": "#8ED6C3",
      "--on-accent": "#0F2A24",
      "--own-bubble": "#23504E",
      "--own-bubble-text": "#E9FBF5",
      "--other-bubble": "#222A58",
      "--danger": "#F29A9A",
      "--backdrop":
        "radial-gradient(110% 70% at 90% -10%, rgba(142, 214, 195, 0.16), transparent 60%), radial-gradient(90% 70% at -10% 110%, rgba(167, 128, 236, 0.20), transparent 60%), #151B36",
      "--avatar-1": "#8ED6C3",
      "--avatar-2": "#B9A4F2",
      "--avatar-3": "#F2B6A0",
      "--avatar-4": "#9FC4F5",
      "--avatar-5": "#E7D58A",
      "--avatar-6": "#F0A6CF",
      "--avatar-ink": "#121833",
      "--radius-lg": "18px",
      "--radius-md": "12px",
      "--radius-sm": "8px",
    },
  },
  {
    id: "daylight",
    name: "Daylight",
    description: "Clear sky, crisp cobalt",
    scheme: "light",
    vars: {
      "--bg": "#EEF3F8",
      "--bg-elev": "#E2E9F1",
      "--surface": "#FFFFFF",
      "--surface-hover": "#F2F6FA",
      "--line": "rgba(28, 36, 51, 0.10)",
      "--text": "#1C2433",
      "--text-muted": "#5B6779",
      "--accent": "#2F5BEA",
      "--on-accent": "#FFFFFF",
      "--own-bubble": "#2F5BEA",
      "--own-bubble-text": "#FFFFFF",
      "--other-bubble": "#FFFFFF",
      "--danger": "#C23B3B",
      "--backdrop":
        "radial-gradient(80% 50% at 80% 0%, rgba(255, 255, 255, 0.9), transparent 70%), linear-gradient(180deg, #F5F8FC 0%, #E3ECF6 100%)",
      "--avatar-1": "#2F5BEA",
      "--avatar-2": "#0E8F7E",
      "--avatar-3": "#C2541F",
      "--avatar-4": "#7A4BD6",
      "--avatar-5": "#B3861A",
      "--avatar-6": "#C2367A",
      "--avatar-ink": "#FFFFFF",
      "--radius-lg": "20px",
      "--radius-md": "14px",
      "--radius-sm": "9px",
    },
  },
  {
    id: "moss",
    name: "Moss",
    description: "Forest floor, lichen and amber",
    scheme: "dark",
    vars: {
      "--bg": "#18201A",
      "--bg-elev": "#121813",
      "--surface": "#212B23",
      "--surface-hover": "#2A362C",
      "--line": "rgba(201, 214, 163, 0.13)",
      "--text": "#E6EAD8",
      "--text-muted": "#9AA58E",
      "--accent": "#E3B45A",
      "--on-accent": "#2A1E05",
      "--own-bubble": "#3A4A2E",
      "--own-bubble-text": "#F1F4E4",
      "--other-bubble": "#232E25",
      "--danger": "#E8957A",
      "--backdrop":
        "radial-gradient(70% 60% at 100% 0%, rgba(201, 214, 163, 0.10), transparent 65%), radial-gradient(60% 50% at 0% 100%, rgba(227, 180, 90, 0.08), transparent 65%), #18201A",
      "--avatar-1": "#C9D6A3",
      "--avatar-2": "#E3B45A",
      "--avatar-3": "#9CC5B0",
      "--avatar-4": "#D9A08B",
      "--avatar-5": "#B7B4E0",
      "--avatar-6": "#E6D39A",
      "--avatar-ink": "#141A12",
      "--radius-lg": "10px",
      "--radius-md": "7px",
      "--radius-sm": "5px",
    },
  },
  {
    id: "rosewater",
    name: "Rosewater",
    description: "Soft blush with deep plum",
    scheme: "light",
    vars: {
      "--bg": "#F7EEF1",
      "--bg-elev": "#EFE1E8",
      "--surface": "#FFF9FB",
      "--surface-hover": "#F6E8EE",
      "--line": "rgba(58, 37, 64, 0.10)",
      "--text": "#3A2540",
      "--text-muted": "#7E6585",
      "--accent": "#B0477A",
      "--on-accent": "#FFFFFF",
      "--own-bubble": "#B0477A",
      "--own-bubble-text": "#FFFFFF",
      "--other-bubble": "#FFFFFF",
      "--danger": "#B23A3A",
      "--backdrop":
        "radial-gradient(80% 60% at 100% 0%, rgba(216, 180, 240, 0.35), transparent 65%), radial-gradient(70% 60% at 0% 100%, rgba(255, 196, 214, 0.45), transparent 65%), #F7EEF1",
      "--avatar-1": "#B0477A",
      "--avatar-2": "#7A54B8",
      "--avatar-3": "#C46B3E",
      "--avatar-4": "#3F7F9C",
      "--avatar-5": "#8B7A1F",
      "--avatar-6": "#2E8B6E",
      "--avatar-ink": "#FFFFFF",
      "--radius-lg": "24px",
      "--radius-md": "16px",
      "--radius-sm": "10px",
    },
  },
  {
    id: "graphite",
    name: "Graphite",
    description: "Quiet neutral grays, no color cast",
    scheme: "dark",
    vars: {
      "--bg": "#1C1D1F",
      "--bg-elev": "#161718",
      "--surface": "#242528",
      "--surface-hover": "#2D2F33",
      "--line": "rgba(231, 231, 229, 0.10)",
      "--text": "#E7E7E5",
      "--text-muted": "#9A9B9E",
      "--accent": "#D9D9D6",
      "--on-accent": "#1C1D1F",
      "--own-bubble": "#3A3C40",
      "--own-bubble-text": "#F2F2F0",
      "--other-bubble": "#26272A",
      "--danger": "#E39A9A",
      "--backdrop": "#1C1D1F",
      "--avatar-1": "#C8C8C4",
      "--avatar-2": "#A9ABB0",
      "--avatar-3": "#D6CFC4",
      "--avatar-4": "#BFC7CC",
      "--avatar-5": "#CFC6CF",
      "--avatar-6": "#B5BDB2",
      "--avatar-ink": "#1C1D1F",
      "--radius-lg": "8px",
      "--radius-md": "6px",
      "--radius-sm": "4px",
    },
  },
];

export const LAYOUTS: { id: Layout; name: string; description: string }[] = [
  { id: "bubbles", name: "Bubbles", description: "Your messages on the right, everyone else's on the left" },
  { id: "cards", name: "Cards", description: "Each run of messages grouped on a card" },
  { id: "compact", name: "Compact", description: "Dense, IRC-style lines with names in a column" },
];

export interface FontChoice {
  id: string;
  name: string;
  /** The CSS font-family list. */
  stack: string;
  description: string;
}

const SYSTEM = `ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;

/** For headings, names and the wordmark. The first is the default. */
export const DISPLAY_FONTS: FontChoice[] = [
  { id: "bricolage", name: "Bricolage Grotesque", stack: DISPLAY, description: "Lively and warm" },
  { id: "fraunces", name: "Fraunces", stack: `"Fraunces Variable", ui-serif, Georgia, serif`, description: "A soft, old-style serif" },
  { id: "space-grotesk", name: "Space Grotesk", stack: `"Space Grotesk Variable", ${SYSTEM}`, description: "Geometric and crisp" },
  { id: "system", name: "System", stack: SYSTEM, description: "Your device's own" },
];

/** For messages and everything else. The first is the default. */
export const BODY_FONTS: FontChoice[] = [
  { id: "atkinson", name: "Atkinson Hyperlegible", stack: BODY, description: "Made to be easy to tell letters apart" },
  { id: "inter", name: "Inter", stack: `"Inter Variable", ${SYSTEM}`, description: "Neutral and compact" },
  { id: "source-serif", name: "Source Serif 4", stack: `"Source Serif 4 Variable", ui-serif, Georgia, serif`, description: "A serif made for screens" },
  { id: "lexend", name: "Lexend", stack: `"Lexend Variable", ${SYSTEM}`, description: "Wide and easy to scan" },
  { id: "system", name: "System", stack: SYSTEM, description: "Your device's own" },
];

/** For code, inline and in blocks. The first is the default. */
export const CODE_FONTS: FontChoice[] = [
  { id: "system-mono", name: "System monospace", stack: `ui-monospace, "SF Mono", Menlo, Consolas, monospace`, description: "Your device's own" },
];

/** The id of a font you name yourself: any font installed on your computer. */
export const CUSTOM_FONT = "custom";

/** A chosen font, or the default if the choice is unknown. */
export function fontChoice(list: FontChoice[], id: string | undefined): FontChoice {
  return list.find((f) => f.id === id) ?? list[0];
}

/**
 * A font name as typed, made safe to quote in CSS: no quotes, backslashes
 * or other characters that could end the declaration, and not too long.
 */
export function cleanFontName(name: unknown): string {
  return (typeof name === "string" ? name : "").replace(/[\u0000-\u001f\u007f"'\\;{}<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 100);
}

/**
 * The CSS font-family list for a choice: a named font of your own first,
 * then the list's default to fall back on; or a font from the list.
 */
export function fontStack(list: FontChoice[], id: string | undefined, custom: unknown): string {
  const name = cleanFontName(custom);
  if (id === CUSTOM_FONT && name) return `"${name}", ${list[0].stack}`;
  return fontChoice(list, id).stack;
}

/**
 * Whether a font by this name is installed, by whether text in it measures
 * differently from each generic fallback; null where that can't be told.
 */
export function fontAvailable(name: string): boolean | null {
  const clean = cleanFontName(name);
  if (!clean) return null;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = document.createElement("canvas").getContext("2d");
  } catch {
    return null;
  }
  if (!ctx) return null;
  const sample = "mmmmmmmmmmlli1WQ@#rqu";
  const generics = ["monospace", "serif", "sans-serif"];
  const bases = generics.map((g) => {
    ctx!.font = `72px ${g}`;
    return ctx!.measureText(sample).width;
  });
  // A device whose generic fonts are all one font can't tell that font, or
  // any it doesn't have, from the rest.
  if (new Set(bases).size === 1) return null;
  for (const [i, generic] of generics.entries()) {
    ctx.font = `72px "${clean}", ${generic}`;
    if (ctx.measureText(sample).width !== bases[i]) return true;
  }
  return false;
}
