/** Quoting messages as Markdown "> " lines (sent as a blockquote; see markdown.ts). */

/** `body` as quote lines, then a blank line to type after. */
export function quoteText(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  return lines.map((l) => (l ? `> ${l}` : ">")).join("\n") + "\n\n";
}

/** Put a quote into `text` where the caret is, on lines of its own. Returns the new text and caret. */
export function insertQuote(text: string, at: { start: number; end: number }, quote: string): { text: string; caret: number } {
  const before = text.slice(0, at.start);
  const after = text.slice(at.end);
  const lead = before && !before.endsWith("\n") ? (before.endsWith("\n\n") ? "" : "\n\n") : "";
  const next = before + lead + quote + after;
  return { text: next, caret: before.length + lead.length + quote.length };
}
