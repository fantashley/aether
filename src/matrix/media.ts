import { useEffect, useMemo, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk";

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
    const res = await fetch(httpUrl, {
      headers: { Authorization: `Bearer ${this.client.getAccessToken()}` },
      signal: this.abort.signal,
    });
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

/** Revoke every blob fetched for this client and stop in-flight requests. Call on sign-out. */
export function disposeMedia(client: MatrixClient) {
  stores.get(client)?.dispose();
}

/**
 * A blob: URL for an mxc:// URI from event content (untrusted: anything that
 * isn't a string is ignored). With a size, the server's thumbnail; without,
 * the original.
 */
export function useMxcUrl(
  client: MatrixClient,
  mxc: unknown,
  kind: MediaKind,
  size?: { width: number; height: number; method?: "crop" | "scale" },
): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const httpUrl = useMemo(() => {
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
  }, [client, mxc, size?.width, size?.height, size?.method]);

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
