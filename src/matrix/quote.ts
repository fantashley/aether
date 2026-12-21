/** Quoting messages as Markdown "> " lines (sent as a blockquote; see markdown.ts). */

/**
 * One line of someone else's text, made literal for Markdown: punctuation
 * that could format, link, or define a link reference (which would reach
 * the rest of your message) is backslash-escaped, and so are markers that
 * would start a heading or list. Indentation is capped at three spaces, so
 * a line can't become an indented code block (where escapes would show).
 */
export function escapeMarkdown(line: string): string {
  const escaped = line.replace(/^[ \t]+/, (lead) => " ".repeat(Math.min(3, lead.replace(/\t/g, "    ").length))).replace(/[\\`*_[\]<>&~!]/g, "\\$&");
  return escaped
    .replace(/^(\s*)([#+=-])/, "$1\\$2")
    .replace(/^(\s*\d+)([.)])/, "$1\\$2");
}

/** `body` as quote lines, taken literally, then a blank line to type after. */
export function quoteText(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  return lines.map((l) => (l ? `> ${escapeMarkdown(l)}` : ">")).join("\n") + "\n\n";
}

/** Put a quote into `text` where the caret is, on lines of its own. Returns the new text and caret. */
export function insertQuote(text: string, at: { start: number; end: number }, quote: string): { text: string; caret: number } {
  const before = text.slice(0, at.start);
  const after = text.slice(at.end);
  const lead = before && !before.endsWith("\n") ? (before.endsWith("\n\n") ? "" : "\n\n") : "";
  const next = before + lead + quote + after;
  return { text: next, caret: before.length + lead.length + quote.length };
}
