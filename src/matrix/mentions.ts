import type { Room, RoomMember } from "matrix-js-sdk";
import { markdownHtml, renderMarkdown } from "./markdown";

/**
 * A person mentioned in a message being written: who, and the exact text
 * (`start`..`end`, their name) that stands for them. Edits elsewhere in the
 * text move it; an edit that touches it drops it.
 */
export interface Mention {
  userId: string;
  name: string;
  start: number;
  end: number;
  /** A link to them that doesn't notify them (as in the message being edited). */
  silent?: boolean;
}

/** The link that marks a mention, as Element and the spec use it. */
export function mentionLink(userId: string): string {
  return `https://matrix.to/#/${encodeURIComponent(userId)}`;
}

/** The user a matrix.to link to a person points at, if it is one. */
export function mentionedUser(href: string): string | null {
  const m = /^https:\/\/matrix\.to\/#\/([^/?#]+)(\?[^#]*)?$/.exec(href);
  if (!m) return null;
  try {
    const id = decodeURIComponent(m[1]);
    return /^@[^:]+:.+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

// Private-use characters, which Markdown leaves alone, mark places in the
// text through rendering, so the parser itself says what is code.
const OPEN = "\uE000";
const CLOSE = "\uE001";
const CARET = "\uE002";

/** Whether the text node holding `mark` is in code, once `text` is rendered. */
function rendersInCode(text: string, mark: string): boolean {
  const doc = new DOMParser().parseFromString(renderMarkdown(text), "text/html");
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeValue?.includes(mark)) return !!n.parentElement?.closest("code, pre");
  }
  return false;
}

/** Whether something typed at `at` is in code, by the Markdown it will be sent as. */
export function caretInCode(text: string, at: number): boolean {
  return rendersInCode(text.slice(0, at) + CARET + text.slice(at), CARET);
}

/**
 * Whether `part`, at `at`, is only text to Markdown: not in code, in a
 * link's address, or itself some of the syntax (so that anything put in its
 * place leaves the rest as it was).
 */
export function showsAsText(text: string, at: number, part: string): boolean {
  if (at < 0 || text.slice(at, at + part.length) !== part) return false;
  const marked = text.slice(0, at) + CARET + text.slice(at + part.length);
  const html = renderMarkdown(marked);
  if (html.split(CARET).length !== 2 || html.replace(CARET, () => escapeHtml(part)) !== renderMarkdown(text)) return false;
  const doc = new DOMParser().parseFromString(html, "text/html");
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.nodeValue?.includes(CARET)) return !n.parentElement?.closest("code, pre");
  }
  return false;
}

/**
 * Whether something typed at `at` would be in code once an inline code span
 * still being typed is closed: `echo :tada before its last backtick.
 */
export function caretInOpenCode(text: string, at: number): boolean {
  const before = text.slice(0, at);
  const runs = new Set(before.match(/`+/g));
  return [...runs].some((run) => rendersInCode(before + CARET + run, CARET));
}

/**
 * The @-word being typed before the caret, if any: an @ at the start or
 * after a space, then up to 40 characters with no space or @. Not in code
 * (by the Markdown it will be sent as).
 */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|\s)@([^\s@]{0,40})$/.exec(before);
  if (!m) return null;
  const start = before.length - m[2].length - 1;
  if (caretInCode(text, start)) return null;
  return { start, query: m[2] };
}

/** The room's members that match what's typed after @, best first: names starting with it, then IDs, then containing it. */
export function suggestMembers(room: Room, query: string, me: string | null, limit = 6): RoomMember[] {
  const q = query.toLowerCase();
  const scored: { member: RoomMember; score: number }[] = [];
  for (const member of room.getJoinedMembers()) {
    if (member.userId === me) continue;
    const name = (member.rawDisplayName || member.name || "").toLowerCase();
    const id = member.userId.toLowerCase();
    const local = id.slice(1, id.indexOf(":") > 0 ? id.indexOf(":") : undefined);
    let score = -1;
    if (!q) score = 0;
    else if (name.startsWith(q) || name.split(/\s+/).some((w) => w.startsWith(q))) score = 3;
    else if (local.startsWith(q)) score = 2;
    else if (name.includes(q) || id.includes(q)) score = 1;
    if (score >= 0) scored.push({ member, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.member.name || "").localeCompare(b.member.name || "") || a.member.userId.localeCompare(b.member.userId));
  return scored.slice(0, limit).map((s) => s.member);
}

/**
 * The part of `before` an edit replaced, from the selection just before it
 * and the caret just after (typing, deleting either way, pasting, or
 * replacing a selection): null if that doesn't explain the change.
 */
export function editRange(before: string, after: string, selection: { start: number; end: number }, caret: number): { start: number; end: number } | null {
  const grow = after.length - before.length;
  const start = Math.min(selection.start, caret);
  const end = caret - grow;
  if (start < 0 || end < start || end > before.length || caret < start) return null;
  return before.slice(0, start) === after.slice(0, start) && before.slice(end) === after.slice(caret) ? { start, end } : null;
}

/**
 * Carry mentions across a change of the text from `before` to `after`
 * (one contiguous change): those after it move, those it touches are
 * dropped. `range`, the part of `before` replaced, says where a change in
 * repeated text was; without it, the change is the part between what
 * the two have in common at either end.
 */
export function remapMentions(before: string, after: string, mentions: Mention[], range?: { start: number; end: number } | null): Mention[] {
  if (before === after && !range) return mentions;
  let head = 0;
  let changedEnd: number; // in `before`
  if (range) {
    head = range.start;
    changedEnd = range.end;
  } else {
    const max = Math.min(before.length, after.length);
    while (head < max && before[head] === after[head]) head++;
    let tail = 0;
    while (tail < max - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
    changedEnd = before.length - tail;
  }
  const shift = after.length - before.length;
  const out: Mention[] = [];
  for (const m of mentions) {
    // Text typed right after a mention (or before it) leaves it whole.
    if (m.end <= head) out.push(m);
    else if (m.start >= changedEnd) out.push({ ...m, start: m.start + shift, end: m.end + shift });
    // Otherwise the change touches it: it's no longer that mention.
  }
  return out;
}

/**
 * Put a person's name in the text at `start`..`end` (replacing what's
 * there, such as the @-word), followed by a space, as a mention.
 */
export function insertMention(
  text: string,
  mentions: Mention[],
  start: number,
  end: number,
  person: { userId: string; name: string },
): { text: string; caret: number; mentions: Mention[] } {
  const eaten = text.slice(end).startsWith(" ") ? end + 1 : end;
  const next = text.slice(0, start) + person.name + " " + text.slice(eaten);
  const moved = remapMentions(text, next, mentions, { start, end: eaten });
  return {
    text: next,
    caret: start + person.name.length + 1,
    mentions: [...moved, { userId: person.userId, name: person.name, start, end: start + person.name.length }],
  };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * The HTML for a message with mentions (null if it would be plain text),
 * and who it mentions: each mention still in the text, and not in code,
 * becomes a link. The body itself is sent as typed.
 */
export function mentionsHtml(body: string, mentions: Mention[]): { html: string | null; userIds: string[] } {
  // Only mentions still exactly in place, without overlaps, in order.
  const live = mentions
    .filter((m) => body.slice(m.start, m.end) === m.name && m.name)
    .sort((a, b) => a.start - b.start)
    .filter((m, i, all) => i === 0 || all[i - 1].end <= m.start);
  if (!live.length) return { html: markdownHtml(body), userIds: [] };
  let marked = "";
  let at = 0;
  live.forEach((m, i) => {
    marked += body.slice(at, m.start) + OPEN + i + CLOSE;
    at = m.end;
  });
  marked += body.slice(at);
  const doc = new DOMParser().parseFromString(renderMarkdown(marked), "text/html");
  const userIds: string[] = [];
  const marks = new RegExp(`${OPEN}(\\d+)${CLOSE}`, "g");
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n as Text);
  for (const node of nodes) {
    const value = node.nodeValue ?? "";
    if (!value.includes(OPEN)) continue;
    const inCode = !!node.parentElement?.closest("code, pre");
    const frag = doc.createDocumentFragment();
    let last = 0;
    for (const hit of value.matchAll(marks)) {
      const m = live[Number(hit[1])];
      frag.append(value.slice(last, hit.index));
      if (inCode || !m) frag.append(m ? m.name : "");
      else {
        const a = doc.createElement("a");
        a.href = mentionLink(m.userId);
        a.textContent = m.name;
        frag.append(a);
        if (!m.silent && !userIds.includes(m.userId)) userIds.push(m.userId);
      }
      last = (hit.index ?? 0) + hit[0].length;
    }
    frag.append(value.slice(last));
    node.replaceWith(frag);
  }
  const html = doc.body.innerHTML.trim();
  // Nothing linked (all in code): as plain as the text itself allows.
  if (!doc.body.querySelector("a")) return { html: markdownHtml(body), userIds };
  return { html: html || `<p>${escapeHtml(body)}</p>`, userIds };
}

/**
 * Like mentionsHtml, without Markdown: the text between mentions is
 * escaped (with its line breaks kept), or with `raw`, taken as HTML the
 * user wrote. Each mention still in place becomes a link. The HTML is null
 * if nothing was linked and the text needs none.
 */
export function mentionsPlainHtml(body: string, mentions: Mention[], raw = false): { html: string | null; userIds: string[] } {
  const live = mentions
    .filter((m) => body.slice(m.start, m.end) === m.name && m.name)
    .sort((a, b) => a.start - b.start)
    .filter((m, i, all) => i === 0 || all[i - 1].end <= m.start);
  const text = (s: string) => (raw ? s : escapeHtml(s).replace(/\n/g, "<br>"));
  const userIds: string[] = [];
  let html = "";
  let at = 0;
  for (const m of live) {
    html += `${text(body.slice(at, m.start))}<a href="${escapeHtml(mentionLink(m.userId))}">${escapeHtml(m.name)}</a>`;
    if (!m.silent && !userIds.includes(m.userId)) userIds.push(m.userId);
    at = m.end;
  }
  html += text(body.slice(at));
  return { html: live.length || raw ? html : null, userIds };
}

/** Whether a text node shows as plain text: not in a link or in code. */
function linkCount(doc: Document): number {
  return doc.querySelectorAll("a[href]").length;
}

function plainText(node: Node): boolean {
  return !node.parentElement?.closest("a, code, pre");
}

/**
 * Where `name` appears in `body` as plain text once rendered (not in a
 * link, its address, or code), in order.
 */
function plainAppearances(body: string, name: string): number[] {
  const out: number[] = [];
  const links = linkCount(new DOMParser().parseFromString(renderMarkdown(body), "text/html"));
  // A name that's a link in itself (\`<alice@example.org>\`) takes its own
  // link away with it; that's fine.
  const own = linkCount(new DOMParser().parseFromString(renderMarkdown(name), "text/html"));
  for (let at = body.indexOf(name); at >= 0; at = body.indexOf(name, at + 1)) {
    const doc = new DOMParser().parseFromString(renderMarkdown(body.slice(0, at) + CARET + body.slice(at + name.length)), "text/html");
    // Taking the name away there undoes more of the body's links than its
    // own (it was a reference link's label, \`[Bob]\`): it belongs to that link.
    if (links - linkCount(doc) > own) continue;
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeValue?.includes(CARET)) {
        if (plainText(n)) out.push(at);
        break;
      }
    }
  }
  return out;
}

/**
 * Whether `name` at `at` in the body comes before the body's `link`th
 * rendered link.
 */
function comesBefore(body: string, at: number, link: number): boolean {
  // Marked just before the name, which leaves every link as it is.
  const doc = new DOMParser().parseFromString(renderMarkdown(body.slice(0, at) + CARET + body.slice(at)), "text/html");
  const target = doc.querySelectorAll("a[href]")[link];
  // Not a place the name could be taken from without undoing a link.
  if (!target) return false;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!(n.nodeValue ?? "").includes(CARET)) continue;
    return !!(n.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING);
  }
  return false;
}

/**
 * The mentions in a message being edited, from its HTML: each link to a
 * person. A link whose label comes after n plain-text appearances of it in
 * the HTML is taken to be the (n+1)th plain-text appearance in the body
 * (as the body renders), so a name also written elsewhere, in a link's
 * address or in code keeps its link where it was. A link written in the
 * body itself (Markdown) stays as written. A link to someone the
 * message's m.mentions leaves out notifies no one (`silent`). Any person
 * it lists in m.mentions without a link is returned in `others`.
 */
export function mentionsInMessage(body: string, formattedBody: string | undefined, mentioned: string[] | null): { mentions: Mention[]; others: string[] } {
  const mentions: Mention[] = [];
  if (formattedBody) {
    const doc = new DOMParser().parseFromString(formattedBody, "text/html");
    // Links the body itself makes (written in Markdown): they stay as
    // written, and their labels aren't plain text in the body. Each is
    // known by its address and label, and by its place among the body's
    // rendered links, to tell it from a mention of the same name (#123).
    const written = [...new DOMParser().parseFromString(renderMarkdown(body), "text/html").querySelectorAll("a[href]")].map(
      (a, index) => ({ key: `${a.getAttribute("href")}\n${a.textContent}`, index }),
    );
    // The HTML's plain text so far, as each link is reached.
    let seen = "";
    const places = new Map<string, number[]>();
    const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (n.nodeType === Node.TEXT_NODE) {
        if (plainText(n)) seen += n.nodeValue ?? "";
        continue;
      }
      const a = n as Element;
      if (a.tagName !== "A" || !a.getAttribute("href")) continue;
      const userId = mentionedUser(a.getAttribute("href")!);
      const name = a.textContent ?? "";
      if (!userId || !name) continue;
      const nth = seen.split(name).length - 1;
      if (!places.has(name)) places.set(name, plainAppearances(body, name));
      const at = places.get(name)![nth];
      // The next written link like this one is it, unless the name's next
      // plain appearance comes first in the body: then this is a mention of
      // that. (Both from the body as it renders, so Markdown in any name,
      // as sent literally, can't throw this off.)
      const own = written.findIndex((w) => w.key === `${a.getAttribute("href")}\n${name}`);
      if (own >= 0 && (at === undefined || !comesBefore(body, at, written[own].index))) {
        written.splice(own, 1);
        continue;
      }
      // Counted among the plain text from here on, as it is in the body.
      seen += name;
      if (at === undefined || mentions.some((m) => m.start < at + name.length && at < m.end)) continue;
      const silent = mentioned !== null && !mentioned.includes(userId);
      mentions.push({ userId, name, start: at, end: at + name.length, ...(silent ? { silent } : {}) });
    }
    mentions.sort((x, y) => x.start - y.start);
  }
  if (!mentioned) return { mentions, others: [] };
  const linked = new Set(mentions.map((m) => m.userId));
  return { mentions, others: mentioned.filter((id) => !linked.has(id)) };
}
