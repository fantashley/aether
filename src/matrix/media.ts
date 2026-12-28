import { useEffect, useMemo, useState } from "react";
import { MediaPrefix, Method, type MatrixClient, type UploadResponse } from "matrix-js-sdk";
import { decryptAttachment, encryptAttachment, type IEncryptedFile } from "matrix-encrypt-attachment";
import { isNative, saveFile } from "../native";

// ---------------------------------------------------------------------------
// Media. Servers on Matrix 1.11+ require authenticated media, so <img src>
// can't point at the homeserver directly: we fetch with the token and hand
// out a blob: URL.
//
// Blob URLs share Aether's origin, so a blob we let the browser render or
// navigate to must never be active content (HTML, SVG, XML...). Three kinds:
//  - "image": only verified raster image types, re-wrapped with that type;
//    anything else is refused. Safe to show inline and to open in a tab.
//  - "playable": likewise, only known video and audio types.
//  - "download": always re-typed as application/octet-stream, so opening it
//    can only ever download it.
//
// The cache is per client (so per session), reference-counted so blobs are
// revoked once nothing shows them, and disposed of on sign-out.

export type MediaKind = "image" | "playable" | "download";

// ---------------------------------------------------------------------------
// Encrypted attachments (part C of #9). In an encrypted room a file is
// uploaded encrypted, and the event (itself encrypted) carries an
// EncryptedFile: where the ciphertext is, its key, IV and SHA-256. We fetch
// the ciphertext, check its hash, decrypt it, and from there treat it like
// any other media, typed by the mimetype the (encrypted) event gives.

/** An EncryptedFile from event content, checked for everything decryption needs. */
export interface EncryptedFile extends IEncryptedFile {
  url: string;
  hashes: { sha256: string };
}

/** Media to load: an mxc:// URI, or an encrypted file with the type its event gives it. */
export type MediaSource = string | { file: EncryptedFile; mimetype?: string };

/** An EncryptedFile, if `v` is a usable one; null otherwise (untrusted event content). */
export function encryptedFileOf(v: unknown): EncryptedFile | null {
  if (!v || typeof v !== "object") return null;
  const f = v as Record<string, unknown>;
  const key = f.key as Record<string, unknown> | undefined;
  const hashes = f.hashes as Record<string, unknown> | undefined;
  if (typeof f.url !== "string" || !f.url.startsWith("mxc://")) return null;
  if (f.v !== "v2" && f.v !== "v1") return null;
  if (typeof f.iv !== "string" || typeof hashes?.sha256 !== "string") return null;
  if (!key || key.kty !== "oct" || key.alg !== "A256CTR" || typeof key.k !== "string") return null;
  if (!Array.isArray(key.key_ops) || !key.key_ops.includes("decrypt")) return null;
  return {
    url: f.url,
    v: f.v,
    iv: f.iv,
    hashes: { sha256: hashes.sha256 },
    key: { kty: "oct", alg: "A256CTR", k: key.k, key_ops: ["encrypt", "decrypt"], ext: true },
  };
}

/**
 * The cache key: everything that decides what a load gives, as an
 * unambiguous tuple (no two different descriptors can share it).
 */
export function cacheKey(kind: MediaKind, httpUrl: string, source: MediaSource | undefined, maxBytes: number | undefined): string {
  const f = source && typeof source !== "string" ? source.file : undefined;
  return JSON.stringify([
    kind,
    httpUrl,
    maxBytes ?? null,
    f ? [f.v, f.key.k, f.iv, f.hashes.sha256, (source as { mimetype?: string }).mimetype ?? null] : null,
  ]);
}

/** What tells one source from another, whatever object holds it. */
export function sourceId(source: MediaSource): string {
  return typeof source === "string" ? source : cacheKey("playable", source.file.url, source, undefined);
}

/** The mxc:// URI a source is at. */
export function sourceUri(source: MediaSource): string {
  return typeof source === "string" ? source : source.file.url;
}

/** Thrown when an automatic load (a preview) would be bigger than it may be. */
export class MediaTooLargeError extends Error {
  constructor() {
    super("too large to preview");
  }
}

/** Read a response's body, giving up once it passes `maxBytes` (whatever Content-Length says). */
export async function readLimited(res: Response, maxBytes: number | undefined): Promise<ArrayBuffer> {
  if (maxBytes === undefined) return res.arrayBuffer();
  const declared = Number(res.headers.get("content-length"));
  if (declared > maxBytes) {
    void res.body?.cancel().catch(() => {});
    throw new MediaTooLargeError();
  }
  if (!res.body) {
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) throw new MediaTooLargeError();
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      void reader.cancel().catch(() => {});
      throw new MediaTooLargeError();
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}

/** Why media couldn't be loaded: refused (not a type we will display) or failed (network, server error). */
export class MediaRefusedError extends Error {
  constructor(readonly mediaType: string) {
    super(`refusing to display media of type ${mediaType || "unknown"}`);
  }
}

const SAFE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
]);

/** Whether Aether shows images of this type (and accepts them as avatars). */
export function isSafeImageType(type: string): boolean {
  return SAFE_IMAGE_TYPES.has(type);
}

const SAFE_PLAYABLE_TYPES = new Set([
  "video/mp4",
  "video/webm",
  "video/ogg",
  "video/quicktime",
  "audio/mpeg",
  "audio/mp4",
  "audio/x-m4a",
  "audio/aac",
  "audio/ogg",
  "audio/webm",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/flac",
  "audio/x-flac",
]);

/** Whether Aether plays video or audio of this type (if the browser can). */
export function isPlayableType(type: string): boolean {
  return SAFE_PLAYABLE_TYPES.has(type);
}

/** The types media may have to be shown as this kind; null for any (a download is made inert). */
function typesFor(kind: MediaKind): Set<string> | null {
  return kind === "image" ? SAFE_IMAGE_TYPES : kind === "playable" ? SAFE_PLAYABLE_TYPES : null;
}

/** How long an unused blob stays cached, in case it's shown again (scrolling, re-renders). */
const IDLE_REVOKE_MS = 60_000;

interface Entry {
  promise: Promise<string>;
  url?: string;
  refs: number;
  timer?: ReturnType<typeof setTimeout>;
}

class MediaStore {
  readonly entries = new Map<string, Entry>();
  readonly abort = new AbortController();
  disposed = false;

  constructor(private readonly client: MatrixClient) {}

  acquire(
    httpUrl: string,
    kind: MediaKind,
    source?: MediaSource,
    maxBytes?: number,
  ): { promise: Promise<string>; release(): void } {
    const key = cacheKey(kind, httpUrl, source, maxBytes);
    let entry = this.entries.get(key);
    if (!entry) {
      const created: Entry = { refs: 0, promise: Promise.resolve("") };
      created.promise = this.load(httpUrl, kind, source, maxBytes).then(
        (url) => {
          if (this.disposed || this.entries.get(key) !== created) {
            URL.revokeObjectURL(url);
            throw new Error("media cache disposed");
          }
          created.url = url;
          return url;
        },
        (err) => {
          if (this.entries.get(key) === created) this.entries.delete(key);
          throw err;
        },
      );
      created.promise.catch(() => {});
      this.entries.set(key, created);
      entry = created;
    }
    const e = entry;
    e.refs++;
    if (e.timer) {
      clearTimeout(e.timer);
      e.timer = undefined;
    }
    let released = false;
    return {
      promise: e.promise,
      release: () => {
        if (released) return;
        released = true;
        e.refs--;
        if (e.refs > 0 || this.disposed) return;
        e.timer = setTimeout(() => {
          if (e.refs > 0 || this.entries.get(key) !== e) return;
          this.entries.delete(key);
          if (e.url) URL.revokeObjectURL(e.url);
        }, IDLE_REVOKE_MS);
      },
    };
  }

  private async load(httpUrl: string, kind: MediaKind, source?: MediaSource, maxBytes?: number): Promise<string> {
    const encrypted = source && typeof source !== "string" ? source : undefined;
    const safe = typesFor(kind);
    // Something encrypted of a type we won't show isn't worth fetching.
    if (encrypted && safe) {
      const type = (encrypted.mimetype ?? "").split(";")[0].trim().toLowerCase();
      if (!safe.has(type)) throw new MediaRefusedError(type);
    }
    // The SDK's authenticated fetch: it adds the current token, and refreshes
    // and retries once if the homeserver rejects it.
    const res = await this.client.http.authedFetch(httpUrl, { signal: this.abort.signal });
    if (!res.ok) throw new Error(`media ${res.status}`);
    let blob: Blob;
    if (encrypted) {
      const ciphertext = await readLimited(res, maxBytes);
      // Checks the ciphertext's SHA-256 before decrypting; throws on a mismatch.
      const plain = await decryptAttachment(ciphertext, encrypted.file);
      if (this.disposed) throw new Error("media cache disposed");
      blob = new Blob([plain], { type: encrypted.mimetype ?? "" });
    } else {
      // (A picture's limit is for encrypted ones: of others, the server gives a thumbnail.)
      blob = kind === "download" && maxBytes !== undefined ? new Blob([await readLimited(res, maxBytes)]) : await res.blob();
    }
    if (safe) {
      const type = blob.type.split(";")[0].trim().toLowerCase();
      if (!safe.has(type)) throw new MediaRefusedError(type);
      return URL.createObjectURL(new Blob([blob], { type }));
    }
    return URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
  }

  /**
   * Drop a cached blob that turned out to be unusable (it won't decode), so
   * the next acquire refetches. Only if it is still that blob: another
   * consumer may already have evicted it and fetched a fresh one.
   */
  evict(httpUrl: string, kind: MediaKind, blobUrl: string, source?: MediaSource, maxBytes?: number) {
    const key = cacheKey(kind, httpUrl, source, maxBytes);
    const e = this.entries.get(key);
    if (!e || e.url !== blobUrl) return;
    this.entries.delete(key);
    if (e.timer) clearTimeout(e.timer);
    if (e.url) URL.revokeObjectURL(e.url);
  }

  dispose() {
    this.disposed = true;
    this.abort.abort();
    for (const e of this.entries.values()) {
      if (e.timer) clearTimeout(e.timer);
      if (e.url) URL.revokeObjectURL(e.url);
    }
    this.entries.clear();
  }
}

const stores = new WeakMap<MatrixClient, MediaStore>();

function storeFor(client: MatrixClient): MediaStore {
  let store = stores.get(client);
  if (!store) {
    store = new MediaStore(client);
    stores.set(client, store);
  }
  return store;
}

/**
 * Upload a file, returning its mxc:// URI. Not client.uploadContent: in a
 * browser that sends with XMLHttpRequest, past the client's fetchFn, so an
 * OAuth session's token handling (oauth.ts) wouldn't see it. This is the
 * SDK's own fetch-based upload, with its token refresh and retry.
 */
export async function uploadFile(client: MatrixClient, file: File): Promise<string> {
  const { content_uri } = await client.http.authedRequest<UploadResponse>(
    Method.Post,
    "/upload",
    file.name ? { filename: file.name } : {},
    file,
    { prefix: MediaPrefix.V3, headers: { "Content-Type": file.type || "application/octet-stream" } },
  );
  return content_uri;
}

/**
 * Encrypt a file and upload only the ciphertext (typed as plain bytes, with
 * no file name), returning the EncryptedFile to send in place of `url`.
 */
export async function uploadEncryptedFile(client: MatrixClient, file: File): Promise<EncryptedFile> {
  const { data, info } = await encryptAttachment(await file.arrayBuffer());
  const { content_uri } = await client.http.authedRequest<UploadResponse>(
    Method.Post,
    "/upload",
    {},
    new Blob([data], { type: "application/octet-stream" }),
    { prefix: MediaPrefix.V3, headers: { "Content-Type": "application/octet-stream" } },
  );
  return { ...info, url: content_uri, hashes: { sha256: info.hashes!.sha256! } };
}

/** Revoke every blob fetched for this client and stop in-flight requests. Call on sign-out. */
export function disposeMedia(client: MatrixClient) {
  stores.get(client)?.dispose();
}

type Size = { width: number; height: number; method?: "crop" | "scale" };

/** The URL to fetch for a source; an encrypted file is always fetched whole (no server thumbnails of ciphertext). */
function sourceUrl(client: MatrixClient, source: unknown, size?: Size): string | null {
  const s = asSource(source);
  if (s && typeof s !== "string") return httpUrlFor(client, s.file.url);
  return httpUrlFor(client, s, size);
}

function httpUrlFor(client: MatrixClient, mxc: unknown, size?: Size): string | null {
  if (typeof mxc !== "string" || !mxc.startsWith("mxc://")) return null;
  return (
    client.mxcUrlToHttp(
      mxc,
      size?.width,
      size?.height,
      // Any resize method turns the request into a thumbnail request.
      size ? (size.method ?? "scale") : undefined,
      false,
      true,
      true,
    ) || null
  );
}

/**
 * Fetch an original attachment and hand it to the browser as a download.
 * Only ever on an explicit click: originals can be huge.
 */
export async function downloadMxc(client: MatrixClient, source: unknown, filename: string): Promise<void> {
  const httpUrl = sourceUrl(client, source);
  const store = storeFor(client);
  if (!httpUrl || store.disposed) throw new Error("This file can't be downloaded.");
  const { promise, release } = store.acquire(httpUrl, "download", asSource(source) ?? undefined);
  try {
    const url = await promise;
    if (isNative) return void (await saveFile(await (await fetch(url)).blob(), filename));
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    // The blob stays until the idle timeout, long after the download has started.
    release();
  }
}

/** What's in an original attachment, decrypted: a copy, to hand over. Rejects with MediaTooLargeError beyond `maxBytes`. */
export async function mxcBytes(client: MatrixClient, source: MediaSource, maxBytes: number): Promise<ArrayBuffer> {
  const httpUrl = sourceUrl(client, source);
  const store = storeFor(client);
  if (!httpUrl || store.disposed) throw new Error("This file can't be loaded.");
  const { promise, release } = store.acquire(httpUrl, "download", asSource(source) ?? undefined, maxBytes);
  try {
    return await (await fetch(await promise)).arrayBuffer();
  } finally {
    release();
  }
}

/** A picture that isn't encrypted, a profile's say, as a file. */
export async function imageBlob(client: MatrixClient, mxc: string): Promise<Blob> {
  const httpUrl = httpUrlFor(client, mxc);
  const store = storeFor(client);
  if (!httpUrl || store.disposed) throw new Error("This picture can't be loaded.");
  const { promise, release } = store.acquire(httpUrl, "image");
  try {
    return await (await fetch(await promise)).blob();
  } finally {
    release();
  }
}

/** Whether this browser can put an image on the clipboard. */
export function canCopyImages(): boolean {
  return typeof ClipboardItem !== "undefined" && !!navigator.clipboard?.write;
}

/**
 * Copy an original image to the clipboard, as PNG (the one image type every
 * browser's clipboard takes). Call it straight from a click or tap: the
 * clipboard is written at once, with the image as a promise, which is what
 * Safari needs to count it as the user's own action.
 */
export function copyImageMxc(client: MatrixClient, source: unknown): Promise<void> {
  if (!canCopyImages()) return Promise.reject(new Error("This browser can't copy images."));
  const png = (async () => {
    const httpUrl = sourceUrl(client, source);
    const store = storeFor(client);
    if (!httpUrl || store.disposed) throw new Error("This image can't be copied.");
    const { promise, release } = store.acquire(httpUrl, "image", asSource(source) ?? undefined);
    try {
      return await pngOf(await promise);
    } finally {
      release();
    }
  })();
  return navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

/** An image (by URL) redrawn as a PNG blob. */
function pngOf(url: string): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("No canvas."));
      ctx.drawImage(img, 0, 0);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't encode the image."))), "image/png");
    };
    img.onerror = () => reject(new Error("Couldn't read the image."));
    img.src = url;
  });
}

export type MediaState =
  | { status: "none" | "loading"; url: null }
  /** `broken()`: call from <img onError> when the browser can't decode it; the state becomes failed. */
  | { status: "ready"; url: string; broken(): void }
  | {
      status: "failed";
      url: null;
      /** refused: not a type we display; invalid: not a usable mxc:// URI; error: the load or decode failed. */
      reason: "refused" | "invalid" | "error";
      mediaType?: string;
      retry(): void;
    };

type Result = { url?: string; error?: unknown };

/**
 * Load an mxc:// URI from event content as a blob: URL, with its loading
 * state. null or undefined means no media (status "none"); any other value
 * that isn't a valid mxc:// URI is untrusted junk and fails as "invalid".
 * With a size, the server's thumbnail; without, the original.
 */
export function useMxcMedia(
  client: MatrixClient,
  mxc: unknown,
  kind: MediaKind,
  size?: Size,
  /** For an automatic load (a preview): the most bytes of an encrypted file to fetch. */
  maxBytes?: number,
): MediaState {
  const httpUrl = useMemo(
    () => sourceUrl(client, mxc, size),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, mxc, size?.width, size?.height, size?.method],
  );
  // An encrypted source's identity is its descriptor, not the object.
  const source = asSource(mxc);
  const sourceKey = source && httpUrl ? cacheKey(kind, httpUrl, source, maxBytes) : "";
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result | null>(null);

  // Forget the result whenever what we're loading changes (client, URL,
  // kind or attempt), during render, so an earlier load's result, even one
  // for the same URL a few changes ago, is never shown for this one.
  const [shown, setShown] = useState({ client, httpUrl, kind, attempt, sourceKey });
  const same = (x: typeof shown) =>
    x.client === client && x.httpUrl === httpUrl && x.kind === kind && x.attempt === attempt && x.sourceKey === sourceKey;
  if (!same(shown)) {
    setShown({ client, httpUrl, kind, attempt, sourceKey });
    setResult(null);
  }

  useEffect(() => {
    const store = storeFor(client);
    if (!httpUrl || store.disposed) return;
    let canceled = false;
    const { promise, release } = store.acquire(httpUrl, kind, source ?? undefined, maxBytes);
    promise.then(
      (url) => !canceled && setResult({ url }),
      (error) => !canceled && setResult({ error }),
    );
    return () => {
      canceled = true;
      release();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, httpUrl, kind, attempt, sourceKey]);

  const retry = () => setAttempt((n) => n + 1);
  if (!httpUrl) {
    if (mxc === null || mxc === undefined) return { status: "none", url: null };
    return { status: "failed", url: null, reason: "invalid", retry };
  }
  const current = same(shown);
  if (!result || !current) return { status: "loading", url: null };
  if (result.url) {
    const url = result.url;
    return {
      status: "ready",
      url,
      broken: () => {
        // Evict the bad blob so a retry refetches it rather than reusing it.
        storeFor(client).evict(httpUrl, kind, url, source ?? undefined, maxBytes);
        setResult({ error: new Error("media could not be decoded") });
      },
    };
  }
  const refused = result.error instanceof MediaRefusedError;
  return {
    status: "failed",
    url: null,
    reason: refused ? "refused" : "error",
    mediaType: refused ? (result.error as MediaRefusedError).mediaType : undefined,
    // Failed loads aren't cached, so the next attempt fetches again.
    retry,
  };
}

/** A source from what useMxcMedia/downloadMxc were given: an mxc string, or an encrypted file. */
function asSource(v: unknown): MediaSource | null {
  if (typeof v === "string") return v;
  // Anything else is untrusted (an avatar_url can be any JSON): only a fully
  // valid encrypted file counts, and nothing in it is read before checking.
  if (!v || typeof v !== "object") return null;
  const o = v as { file?: unknown; mimetype?: unknown };
  const file = encryptedFileOf(o.file);
  if (!file) return null;
  return { file, mimetype: typeof o.mimetype === "string" ? o.mimetype : undefined };
}

/**
 * Just the blob: URL from {@link useMxcMedia}, or null while loading or on
 * failure. For avatars: only a plain mxc:// string is taken (an avatar_url
 * is any JSON a member chose).
 */
export function useMxcUrl(client: MatrixClient, mxc: unknown, kind: MediaKind, size?: Size): string | null {
  return useMxcMedia(client, typeof mxc === "string" ? mxc : null, kind, size).url;
}
