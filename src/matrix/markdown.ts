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

/** `body` rendered as Markdown, always (see markdownHtml for when to send it). */
export function renderMarkdown(body: string): string {
  return md.render(body).trim();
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

/**
 * Whether the caret, after `before`, is inside an unclosed fenced code
 * block, by CommonMark's rules: a fence opens with three or more ` or ~
 * (up to three spaces in; a backtick fence's info string has no
 * backticks) and closes only on a run of the same character at least as
 * long, with nothing but spaces after it.
 */
export function inCodeFence(before: string): boolean {
  let open: { char: string; length: number } | null = null;
  for (const line of before.split("\n")) {
    if (open) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
      if (close && close[1][0] === open.char && close[1].length >= open.length) open = null;
    } else {
      const start = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (start && !(start[1][0] === "`" && start[2].includes("`"))) open = { char: start[1][0], length: start[1].length };
    }
  }
  return open !== null;
}
