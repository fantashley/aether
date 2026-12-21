// The full emoji set (Unicode, via emojibase, as Element uses), loaded only
// when a picker first opens.

export interface Emoji {
  unicode: string;
  label: string;
  /** Group index (see GROUPS). */
  group: number;
  order: number;
  /** Lowercased, for matching: the name, its :shortcodes: and tags. */
  name: string;
  shortcodes: string[];
  tags: string[];
  /** Variants by skin tone 1 (light) to 5 (dark), when it has them. */
  skins?: string[];
}

export const GROUPS = [
  { id: 0, name: "Smileys & emotion", icon: "😀" },
  { id: 1, name: "People & body", icon: "👋" },
  { id: 3, name: "Animals & nature", icon: "🐻" },
  { id: 4, name: "Food & drink", icon: "🍔" },
  { id: 5, name: "Travel & places", icon: "🚗" },
  { id: 6, name: "Activities", icon: "⚽" },
  { id: 7, name: "Objects", icon: "💡" },
  { id: 8, name: "Symbols", icon: "❤️" },
  { id: 9, name: "Flags", icon: "🏳️" },
] as const;

/** An emojibase entry: the full data names the character `emoji`, the compact data `unicode`. */
interface RawEmoji {
  hexcode: string;
  label: string;
  unicode?: string;
  emoji?: string;
  group?: number;
  order?: number;
  /** The Unicode emoji version it arrived in. */
  version?: number;
  tags?: string[];
  skins?: { hexcode: string; unicode?: string; emoji?: string; tone?: number | number[]; version?: number }[];
}

const charOf = (e: { unicode?: string; emoji?: string }) => e.unicode ?? e.emoji ?? "";

import { newestDrawableVersion } from "./emojiSupport";

let loading: Promise<Emoji[]> | null = null;

/**
 * Every emoji people can pick, in Unicode's order (component pieces left
 * out), leaving out those newer than this system can draw.
 */
export function loadEmoji(): Promise<Emoji[]> {
  loading ??= Promise.all([
    import("emojibase-data/en/data.json"),
    import("emojibase-data/en/shortcodes/emojibase.json"),
  ]).then(([data, codes]) =>
    toEmoji(data.default as RawEmoji[], codes.default as Record<string, string | string[]>, newestDrawableVersion()),
  );
  // A failed load can be tried again.
  loading.catch(() => (loading = null));
  return loading;
}

export function toEmoji(raw: RawEmoji[], shortcodes: Record<string, string | string[]>, newestVersion = Infinity): Emoji[] {
  return raw
    .filter((e) => typeof e.group === "number" && e.group !== 2 && typeof e.order === "number")
    .filter((e) => (e.version ?? 0) <= newestVersion && charOf(e))
    .sort((a, b) => a.order! - b.order!)
    .map((e) => {
      const codes = shortcodes[e.hexcode];
      return {
        unicode: charOf(e),
        label: e.label,
        group: e.group!,
        order: e.order!,
        name: e.label.toLowerCase(),
        shortcodes: (Array.isArray(codes) ? codes : codes ? [codes] : []).map((c) => c.toLowerCase()),
        tags: (e.tags ?? []).map((t) => t.toLowerCase()),
        skins: toneVariants(e.skins, newestVersion),
      };
    });
}

const TONE_MODIFIERS = ["1F3FB", "1F3FC", "1F3FD", "1F3FE", "1F3FF"];

/**
 * The five variants with a single skin tone, indexed by tone (light to
 * dark). Two-person emoji also come in mixed pairs, which are left out;
 * same-tone pairs repeat one modifier and count as that tone.
 */
function toneVariants(skins: RawEmoji["skins"], newestVersion = Infinity): string[] | undefined {
  if (!skins) return undefined;
  const byTone: (string | undefined)[] = [undefined, undefined, undefined, undefined, undefined];
  for (const s of skins) {
    // A variant can be newer than its emoji: then the emoji has no tones here.
    if ((s.version ?? 0) > newestVersion || !charOf(s)) continue;
    const mods = new Set(s.hexcode.split("-").filter((p) => TONE_MODIFIERS.includes(p)));
    if (mods.size !== 1) continue;
    const tone = TONE_MODIFIERS.indexOf([...mods][0]);
    byTone[tone] ??= charOf(s);
  }
  // Each of the five, checked by index (a sparse array's holes would pass every()).
  return byTone.every((v) => typeof v === "string") ? (byTone as string[]) : undefined;
}

/**
 * How well `e` matches `q`: an exact :shortcode: first (most of all when
 * the query is written as one), then the exact name, an exact tag, then
 * words starting with it, then containing it.
 */
function score(e: Emoji, q: string, asShortcode: boolean): number {
  if (e.shortcodes.includes(q)) return asShortcode ? 100 : 9;
  if (e.name === q) return 8;
  if (e.tags.includes(q)) return 7;
  if (e.shortcodes.some((c) => c.startsWith(q))) return 6;
  if (e.name.startsWith(q) || e.name.split(/[\s:,]+/).some((w) => w.startsWith(q))) return 5;
  if (e.tags.some((t) => t.startsWith(q))) return 4;
  if (e.name.includes(q) || e.shortcodes.some((c) => c.includes(q))) return 2;
  if (e.tags.some((t) => t.includes(q))) return 1;
  return 0;
}

/** Emoji matching `query` (words or a :shortcode:), best first. */
export function searchEmoji(all: Emoji[], query: string, limit = 200): Emoji[] {
  const raw = query.trim().toLowerCase();
  const asShortcode = raw.startsWith(":");
  const q = raw.replace(/^:|:$/g, "");
  if (!q) return [];
  const scored: { e: Emoji; score: number }[] = [];
  for (const e of all) {
    const s = score(e, q, asShortcode);
    if (s) scored.push({ e, score: s });
  }
  return scored.sort((a, b) => b.score - a.score || a.e.order - b.e.order).slice(0, limit).map((s) => s.e);
}

/** The emoji to show for a skin tone (0: none, 1 light to 5 dark). */
export function withSkin(e: Emoji, tone: number): string {
  return tone >= 1 && tone <= 5 && e.skins ? e.skins[tone - 1] : e.unicode;
}

const RECENT_KEY = "aether.emoji.recent";
const TONE_KEY = "aether.emoji.tone";
const MAX_RECENT = 24;

/** Recently used emoji, most recent first. */
export function recentEmoji(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 32).slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

export function rememberEmoji(unicode: string): void {
  const next = [unicode, ...recentEmoji().filter((u) => u !== unicode)].slice(0, MAX_RECENT);
  localStorage.setItem(RECENT_KEY, JSON.stringify(next));
}

export function savedTone(): number {
  const n = Number(localStorage.getItem(TONE_KEY));
  return Number.isInteger(n) && n >= 0 && n <= 5 ? n : 0;
}

export function saveTone(tone: number): void {
  localStorage.setItem(TONE_KEY, String(tone));
}
