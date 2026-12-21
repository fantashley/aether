import { useEffect, useMemo, useState } from "react";
import { MediaPrefix, Method, type MatrixClient, type UploadResponse } from "matrix-js-sdk";

// ---------------------------------------------------------------------------
// Media. Servers on Matrix 1.11+ require authenticated media, so <img src>
// can't point at the homeserver directly: we fetch with the token and hand
// out a blob: URL.
//
// Blob URLs share Aether's origin, so a blob we let the browser render or
// navigate to must never be active content (HTML, SVG, XML...). Two kinds:
//  - "image": only verified raster image types, re-wrapped with that type;
//    anything else is refused. Safe to show inline and to open in a tab.
//  - "download": always re-typed as application/octet-stream, so opening it
//    can only ever download it.
//
// The cache is per client (so per session), reference-counted so blobs are
// revoked once nothing shows them, and disposed of on sign-out.

export type MediaKind = "image" | "download";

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

  acquire(httpUrl: string, kind: MediaKind): { promise: Promise<string>; release(): void } {
    const key = `${kind} ${httpUrl}`;
    let entry = this.entries.get(key);
    if (!entry) {
      const created: Entry = { refs: 0, promise: Promise.resolve("") };
      created.promise = this.load(httpUrl, kind).then(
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

  private async load(httpUrl: string, kind: MediaKind): Promise<string> {
    // The SDK's authenticated fetch: it adds the current token, and refreshes
    // and retries once if the homeserver rejects it.
    const res = await this.client.http.authedFetch(httpUrl, { signal: this.abort.signal });
    if (!res.ok) throw new Error(`media ${res.status}`);
    const blob = await res.blob();
    if (kind === "image") {
      const type = blob.type.split(";")[0].trim().toLowerCase();
      if (!SAFE_IMAGE_TYPES.has(type)) throw new MediaRefusedError(type);
      return URL.createObjectURL(new Blob([blob], { type }));
    }
    return URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
  }

  /**
   * Drop a cached blob that turned out to be unusable (it won't decode), so
   * the next acquire refetches. Only if it is still that blob: another
   * consumer may already have evicted it and fetched a fresh one.
   */
  evict(httpUrl: string, kind: MediaKind, blobUrl: string) {
    const key = `${kind} ${httpUrl}`;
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

/** Revoke every blob fetched for this client and stop in-flight requests. Call on sign-out. */
export function disposeMedia(client: MatrixClient) {
  stores.get(client)?.dispose();
}

type Size = { width: number; height: number; method?: "crop" | "scale" };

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
export async function downloadMxc(client: MatrixClient, mxc: unknown, filename: string): Promise<void> {
  const httpUrl = httpUrlFor(client, mxc);
  const store = storeFor(client);
  if (!httpUrl || store.disposed) throw new Error("This file can't be downloaded.");
  const { promise, release } = store.acquire(httpUrl, "download");
  try {
    const url = await promise;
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
export function useMxcMedia(client: MatrixClient, mxc: unknown, kind: MediaKind, size?: Size): MediaState {
  const httpUrl = useMemo(
    () => httpUrlFor(client, mxc, size),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, mxc, size?.width, size?.height, size?.method],
  );
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Result | null>(null);

  // Forget the result whenever what we're loading changes (client, URL,
  // kind or attempt), during render, so an earlier load's result, even one
  // for the same URL a few changes ago, is never shown for this one.
  const [shown, setShown] = useState({ client, httpUrl, kind, attempt });
  if (shown.client !== client || shown.httpUrl !== httpUrl || shown.kind !== kind || shown.attempt !== attempt) {
    setShown({ client, httpUrl, kind, attempt });
    setResult(null);
  }

  useEffect(() => {
    const store = storeFor(client);
    if (!httpUrl || store.disposed) return;
    let cancelled = false;
    const { promise, release } = store.acquire(httpUrl, kind);
    promise.then(
      (url) => !cancelled && setResult({ url }),
      (error) => !cancelled && setResult({ error }),
    );
    return () => {
      cancelled = true;
      release();
    };
  }, [client, httpUrl, kind, attempt]);

  const retry = () => setAttempt((n) => n + 1);
  if (!httpUrl) {
    if (mxc === null || mxc === undefined) return { status: "none", url: null };
    return { status: "failed", url: null, reason: "invalid", retry };
  }
  const current = shown.client === client && shown.httpUrl === httpUrl && shown.kind === kind && shown.attempt === attempt;
  if (!result || !current) return { status: "loading", url: null };
  if (result.url) {
    const url = result.url;
    return {
      status: "ready",
      url,
      broken: () => {
        // Evict the bad blob so a retry refetches it rather than reusing it.
        storeFor(client).evict(httpUrl, kind, url);
        setResult({ error: new Error("image could not be decoded") });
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

/** Just the blob: URL from {@link useMxcMedia}, or null while loading or on failure. */
export function useMxcUrl(client: MatrixClient, mxc: unknown, kind: MediaKind, size?: Size): string | null {
  return useMxcMedia(client, mxc, kind, size).url;
}
