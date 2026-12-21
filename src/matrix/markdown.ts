import MarkdownIt from "markdown-it";

/**
 * Markdown for outgoing messages, as Element does: CommonMark without raw
 * HTML (typed tags are escaped), single newlines kept as line breaks, no
 * smart quotes or automatic links (receivers link URLs themselves).
 */
const md = new MarkdownIt("commonmark", { html: false, xhtmlOut: false, breaks: true, linkify: false, typographer: false });

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * The HTML to send with `body`, or null when the Markdown adds nothing (a
 * plain paragraph), so ordinary messages stay plain text.
 */
export function markdownHtml(body: string): string | null {
  const html = md.render(body).trim();
  const plain = `<p>${escapeHtml(body.trim()).replace(/\n/g, "<br>\n")}</p>`;
  return html === plain ? null : html;
}

/** Whether the caret, after `before`, is inside an unclosed ``` code fence. */
export function inCodeFence(before: string): boolean {
  let open = false;
  for (const line of before.split("\n")) if (/^\s{0,3}(```|~~~)/.test(line)) open = !open;
  return open;
}
