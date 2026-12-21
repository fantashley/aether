// Link previews, as in Element: a card under a message's first link, from
// the homeserver's preview_url. Only in unencrypted rooms: asking the server
// about a link in an encrypted room would tell it what was said there.
import { useEffect, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { formattedHtml, stripReplyFallback, text } from "./events";

export interface LinkPreview {
  url: string;
  title?: string;
  description?: string;
  siteName?: string;
  /** An mxc:// image the server stored for it. */
  image?: string;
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
const SKIPPED = new Set(["CODE", "PRE"]);

/**
 * The first link in formatted content, in reading order: a link's href, or a
 * URL written out in text, whichever comes first. Text is read in runs that
 * end at each block and line break, so a URL never takes in what follows it.
 */
function firstFormattedLink(root: Element): string | null {
  let run = "";
  const flush = (): string | null => {
    const text = run;
    run = "";
    for (const m of text.matchAll(new RegExp(URL_RE, "g"))) {
      const url = previewable(m[0]);
      if (url) return url;
    }
    return null;
  };
  const walk = (node: Node): string | null => {
    if (node.nodeType === Node.TEXT_NODE) {
      run += node.nodeValue ?? "";
      return null;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return null;
    const el = node as Element;
    if (SKIPPED.has(el.tagName) || el.hasAttribute("data-mx-spoiler")) return flush();
    if (el.tagName === "A") {
      const before = flush();
      if (before) return before;
      // A link's own text isn't searched: its href is what it links to.
      return previewable(el.getAttribute("href") ?? "");
    }
    const block = BREAKS.has(el.tagName);
    if (block) {
      const before = flush();
      if (before) return before;
    }
    for (const child of el.childNodes) {
      const found = walk(child);
      if (found) return found;
    }
    return block ? flush() : null;
  };
  return walk(root) ?? flush();
}

/**
 * The first link in a message to preview, or null. Links in code, in
 * spoilers and in the quoted reply are left alone.
 */
export function previewLinkOf(content: Record<string, unknown>, isReply: boolean): string | null {
  const html = formattedHtml(content);
  if (html) return firstFormattedLink(new DOMParser().parseFromString(`<body>${html}</body>`, "text/html").body);
  const body = withoutCode(stripReplyFallback(text(content.body), isReply));
  for (const m of body.matchAll(new RegExp(URL_RE, "g"))) {
    const url = previewable(m[0]);
    if (url) return url;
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
