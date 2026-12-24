// Link previews, as in Element: a card under a message's link. In an
// unencrypted room it's from the homeserver's preview_url. Asking that about
// a link in an encrypted room would tell the server what was said there, so
// there it's only ever what the sender put in the message itself (MSC4095).
import { useEffect, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { formattedHtml, stripReplyFallback, text } from "./events";
import { encryptedFileOf, type MediaSource } from "./media";

export interface LinkPreview {
  url: string;
  title?: string;
  description?: string;
  siteName?: string;
  /** An mxc:// image stored for it, or an encrypted one the sender did. */
  image?: MediaSource;
  imageWidth?: number;
  imageHeight?: number;
}

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 400;
const URL_RE = /https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"]/;

/** A link worth previewing: http(s), not a Matrix permalink (those open in Aether). */
function previewable(href: string): string | null {
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.hostname === "matrix.to") return null;
  return u.toString();
}

/** Drops code (fenced and inline) from a plain body: links there are quoted, not shared. */
function withoutCode(body: string): string {
  return body.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/`[^`\n]*`/g, " ");
}

// Elements that end a run of text: a link can't run across them.
const BREAKS = new Set([
  "P", "DIV", "BR", "HR", "LI", "UL", "OL", "BLOCKQUOTE", "H1", "H2", "H3", "H4", "H5", "H6",
  "TABLE", "THEAD", "TBODY", "TR", "TH", "TD", "CAPTION", "DETAILS", "SUMMARY",
]);
// Quoted, or folded away until opened.
const SKIPPED = new Set(["CODE", "PRE", "DETAILS"]);

/**
 * The links in formatted content, in reading order: a link's href, or a URL
 * written out in text. Text is read in runs that end at each block and line
 * break, so a URL never takes in what follows it.
 */
function* formattedLinks(root: Element): Generator<string> {
  let run = "";
  function* flush(): Generator<string> {
    const text = run;
    run = "";
    yield* linksIn(text);
  }
  function* walk(node: Node): Generator<string> {
    if (node.nodeType === Node.TEXT_NODE) run += node.nodeValue ?? "";
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (SKIPPED.has(el.tagName) || el.hasAttribute("data-mx-spoiler")) return yield* flush();
    if (el.tagName === "A") {
      yield* flush();
      // A link's own text isn't searched: its href is what it links to.
      const url = previewable(el.getAttribute("href") ?? "");
      if (url && !el.querySelector("[data-mx-spoiler]")) yield url;
      return;
    }
    const block = BREAKS.has(el.tagName);
    if (block) yield* flush();
    for (const child of el.childNodes) yield* walk(child);
    if (block) yield* flush();
  }
  yield* walk(root);
  yield* flush();
}

function* linksIn(body: string): Generator<string> {
  for (const m of body.matchAll(new RegExp(URL_RE, "g"))) {
    const url = previewable(m[0]);
    if (url) yield url;
  }
}

/** The links in a message that could have a preview: not those in code, hidden (in spoilers, or folded away) or in the quoted reply. */
function linksOf(content: Record<string, unknown>, isReply: boolean): Generator<string> {
  const html = formattedHtml(content);
  if (html) return formattedLinks(new DOMParser().parseFromString(`<body>${html}</body>`, "text/html").body);
  return linksIn(withoutCode(stripReplyFallback(text(content.body), isReply)));
}

/** Of the sender's list, the most entries to look at. */
const MAX_LISTED = 50;

/** What the sender says about links in the message, by link; null if they say nothing. Under its older name too. */
function listed(content: Record<string, unknown>): Map<string, Record<string, unknown>> | null {
  const list = [content["m.url_previews"], content["com.beeper.linkpreviews"]].find(Array.isArray) as unknown[] | undefined;
  if (!list) return null;
  const found = new Map<string, Record<string, unknown>>();
  for (const entry of list.slice(0, MAX_LISTED)) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const url = previewable(text(e["matrix:matched_url"]) || text(e.matched_url));
    if (url && !found.has(url)) found.set(url, e);
  }
  return found;
}

/**
 * The link in a message to ask the server about, or null: the first, of
 * those the sender listed if they did (an empty list is for none). What else
 * the list says of it isn't used: anyone could make up anything there.
 */
export function previewLinkOf(content: Record<string, unknown>, isReply: boolean): string | null {
  const list = listed(content);
  if (list && !list.size) return null;
  for (const url of linksOf(content, isReply)) if (!list || list.has(url)) return url;
  return null;
}

/** The preview the sender put in the message, for the first of its links that has one. For encrypted rooms, where nobody else can say. */
export function bundledPreviewOf(content: Record<string, unknown>, isReply: boolean): LinkPreview | null {
  const list = listed(content);
  if (!list?.size) return null;
  for (const url of linksOf(content, isReply)) {
    const entry = list.get(url);
    const preview = entry && toLinkPreview(url, entry);
    if (!preview) continue;
    const file = encryptedFileOf(entry["matrix:image:encrypted"] ?? entry["beeper:image:encryption"]);
    if (file) preview.image = { file, mimetype: text(entry["og:image:type"]) || undefined };
    // The link's own site is shown instead: the name could be another's.
    return { ...preview, siteName: undefined };
  }
  return null;
}

const clip = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/\s+/g, " ").trim();
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
};
const size = (v: unknown): number | undefined => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
};

/** The server's OpenGraph answer as a card, or null when it says nothing worth showing. */
export function toLinkPreview(url: string, raw: unknown): LinkPreview | null {
  if (!raw || typeof raw !== "object") return null;
  const og = raw as Record<string, unknown>;
  const title = clip(og["og:title"], MAX_TITLE);
  const description = clip(og["og:description"], MAX_DESCRIPTION);
  if (!title && !description) return null;
  const image = typeof og["og:image"] === "string" && og["og:image"].startsWith("mxc://") ? og["og:image"] : undefined;
  return {
    url,
    title,
    description: description === title ? undefined : description,
    siteName: clip(og["og:site_name"], 80),
    image,
    imageWidth: image ? size(og["og:image:width"]) : undefined,
    imageHeight: image ? size(og["og:image:height"]) : undefined,
  };
}

/** The preview of `url` as of `ts`, or null (none, not yet, or asking failed). Asks only when `url` is given. */
export function useLinkPreview(client: MatrixClient, url: string | null, ts: number): LinkPreview | null {
  const [found, setFound] = useState<{ url: string; preview: LinkPreview | null } | null>(null);
  useEffect(() => {
    if (!url) return;
    let live = true;
    // Through a promise, so a client that can't ask fails quietly.
    Promise.resolve()
      .then(() => client.getUrlPreview(url, ts))
      .then(
      (raw) => live && setFound({ url, preview: toLinkPreview(url, raw) }),
      () => live && setFound({ url, preview: null }),
    );
    return () => {
      live = false;
    };
  }, [client, url, ts]);
  return url && found?.url === url ? found.preview : null;
}

// Previews you've hidden, by event, kept on this device.
const HIDDEN_KEY = "aether.hiddenPreviews";
const MAX_HIDDEN = 500;

function hiddenList(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function isPreviewHidden(eventId: string): boolean {
  return hiddenList().includes(eventId);
}

/** Hides an event's preview for good on this device; the oldest are forgotten past MAX_HIDDEN. */
export function hidePreview(eventId: string): void {
  const list = hiddenList().filter((id) => id !== eventId);
  list.push(eventId);
  try {
    localStorage.setItem(HIDDEN_KEY, JSON.stringify(list.slice(-MAX_HIDDEN)));
  } catch {
    // Storage full or off: hidden for now only.
  }
}
