// The full emoji set (Unicode, via emojibase, as Element uses), loaded only
// when a picker first opens.

export interface Emoji {
  unicode: string;
  label: string;
  /** Group index (see GROUPS). */
  group: number;
  order: number;
  /** Lowercased words to match: label, tags and shortcodes. */
  terms: string[];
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

interface RawEmoji {
  hexcode: string;
  label: string;
  unicode: string;
  group?: number;
  order?: number;
  tags?: string[];
  skins?: { hexcode: string; unicode: string; tone?: number | number[] }[];
}

let loading: Promise<Emoji[]> | null = null;

/** Every emoji people can pick, in Unicode's order (component pieces left out). */
export function loadEmoji(): Promise<Emoji[]> {
  loading ??= Promise.all([
    import("emojibase-data/en/compact.json"),
    import("emojibase-data/en/shortcodes/emojibase.json"),
  ]).then(([data, codes]) => toEmoji(data.default as RawEmoji[], codes.default as Record<string, string | string[]>));
  // A failed load can be tried again.
  loading.catch(() => (loading = null));
  return loading;
}

export function toEmoji(raw: RawEmoji[], shortcodes: Record<string, string | string[]>): Emoji[] {
  return raw
    .filter((e) => typeof e.group === "number" && e.group !== 2 && typeof e.order === "number")
    .sort((a, b) => a.order! - b.order!)
    .map((e) => {
      const codes = shortcodes[e.hexcode];
      const terms = [e.label, ...(e.tags ?? []), ...(Array.isArray(codes) ? codes : codes ? [codes] : [])].map((t) => t.toLowerCase());
      // Single-tone variants only (two-person emoji also come in mixed pairs).
      const skins = e.skins?.filter((s) => s.hexcode.split("-").filter((p) => /^1F3F[B-F]$/.test(p)).length === 1);
      return {
        unicode: e.unicode,
        label: e.label,
        group: e.group!,
        order: e.order!,
        terms,
        skins: skins && skins.length === 5 ? skins.map((s) => s.unicode) : undefined,
      };
    });
}

/**
 * Emoji matching `query` (words or a :shortcode:), best first: a term that
 * is the query, then terms starting with it, then terms containing it.
 */
export function searchEmoji(all: Emoji[], query: string, limit = 200): Emoji[] {
  const q = query.trim().toLowerCase().replace(/^:|:$/g, "");
  if (!q) return [];
  const scored: { e: Emoji; score: number }[] = [];
  for (const e of all) {
    let score = 0;
    for (const t of e.terms) {
      const s = t === q ? 3 : t.startsWith(q) ? 2 : t.includes(q) ? 1 : 0;
      if (s > score) score = s;
      if (score === 3) break;
    }
    if (score) scored.push({ e, score });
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
