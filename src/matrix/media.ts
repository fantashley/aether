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
      if (!SAFE_IMAGE_TYPES.has(type)) throw new Error(`refusing to display media of type ${type || "unknown"}`);
      return URL.createObjectURL(new Blob([blob], { type }));
    }
    return URL.createObjectURL(new Blob([blob], { type: "application/octet-stream" }));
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

/**
 * A blob: URL for an mxc:// URI from event content (untrusted: anything that
 * isn't a string is ignored; pass null to fetch nothing). With a size, the
 * server's thumbnail; without, the original.
 */
export function useMxcUrl(
  client: MatrixClient,
  mxc: unknown,
  kind: MediaKind,
  size?: Size,
): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const httpUrl = useMemo(
    () => httpUrlFor(client, mxc, size),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, mxc, size?.width, size?.height, size?.method],
  );

  useEffect(() => {
    setUrl(null);
    const store = storeFor(client);
    if (!httpUrl || store.disposed) return;
    let cancelled = false;
    const { promise, release } = store.acquire(httpUrl, kind);
    promise.then(
      (u) => !cancelled && setUrl(u),
      () => {},
    );
    return () => {
      cancelled = true;
      release();
    };
  }, [client, httpUrl, kind]);

  return url;
}
