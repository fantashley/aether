import { searchEmoji, type Emoji } from "./emoji";
import { caretInCode, caretInOpenCode } from "./mentions";

/**
 * The :name being typed before the caret, if any: a colon at the start or
 * after a space, then at least two characters of a name, so times, links
 * and smileys like :D don't count. Not in code,
 * nor in a code span still being typed.
 */
export function emojiQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s):([a-z0-9_+-]{2,40})$/i.exec(before);
  if (!m) return null;
  const start = before.length - m[2].length - 1;
  return caretInCode(text, start) || caretInOpenCode(text, start) ? null : { start, query: m[2] };
}

/** A :shortcode: just closed before the caret, if it's exactly one emoji's. */
export function closedShortcode(all: Emoji[], text: string, caret: number): { start: number; emoji: Emoji } | null {
  if (text[caret - 1] !== ":") return null;
  const q = emojiQuery(text.slice(0, caret - 1) + text.slice(caret), caret - 1);
  if (!q) return null;
  const emoji = all.find((e) => e.shortcodes.includes(q.query.toLowerCase()));
  return emoji ? { start: q.start, emoji } : null;
}

/** Emoji to suggest for what's typed after the colon, best first. */
export function suggestEmoji(all: Emoji[], query: string, limit = 8): Emoji[] {
  return searchEmoji(all, `:${query}`, limit);
}

/** The shortcode to show for a suggestion: one that matches what's typed, if any does. */
export function shownShortcode(e: Emoji, query: string): string {
  const q = query.toLowerCase();
  const code = e.shortcodes.find((c) => c.startsWith(q)) ?? e.shortcodes.find((c) => c.includes(q)) ?? e.shortcodes[0];
  return code ? `:${code}:` : e.label;
}
