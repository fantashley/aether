import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { extrasUrl, frameUrl, workerUrl } from "virtual:pdf-frame";
import { useClient } from "../matrix/hooks";
import { downloadMxc, MediaTooLargeError, mxcBytes, type MediaSource } from "../matrix/media";
import { fromFrame, type ToFrame } from "../pdf/protocol";

/** The largest PDF opened here: it's in memory twice over while it's read. */
const MAX_BYTES = 100 * 1024 * 1024;
/** How long the frame may take to start, once it has loaded. */
const START_MS = 3000;
/** How long the extras may take: pages that need them wait, and those after them too. */
const EXTRAS_MS = 30_000;
const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

/**
 * The frame's page. A PDF is someone else's, and reading one is complicated,
 * so PDF.js runs where a flaw in it would reach nothing: sandboxed without an
 * origin, so without Aether's page and storage. Its policy runs no script but
 * Aether's own, however one gets in, and closes the network. Two ways out are
 * left to a script that ran anyway: index.html's policy lets the frame go to
 * Aether's own server only, and WebRTC, which no policy stops yet, is taken
 * away before PDF.js loads.
 */
function framePage(): string {
  const script = new URL(frameUrl, location.href).href;
  const policy = `default-src 'none'; script-src ${script} 'wasm-unsafe-eval'; worker-src blob:; style-src 'unsafe-inline'; img-src blob: data:; font-src blob: data:; base-uri 'none'; webrtc 'block'`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><style>
html { background: #3a3a3e; }
body { margin: 0; padding: 12px; box-sizing: border-box; width: max-content; min-width: 100%; }
.page { margin: 0 auto 12px; background: #fff; box-shadow: 0 1px 6px #0006; }
.page canvas { display: block; width: 100%; height: 100%; }
</style></head><body><script src="${script}"></script></body></html>`;
}

const FAILURES = {
  password: "This PDF needs a password, which Aether can't ask for. You can download it.",
  damaged: "This PDF can't be shown here. You can download it.",
  large: "This PDF is too large to show here. You can download it.",
  load: "Couldn't load this PDF.",
  start: "Couldn't load this PDF.",
};

/** A PDF from a message, to read here. */
export function PdfViewer({ source, name, onClose }: { source: MediaSource; name: string; onClose(): void }) {
  const client = useClient();
  const frame = useRef<HTMLIFrameElement>(null);
  const [page] = useState(framePage);
  const [attempt, setAttempt] = useState(0);
  const [failure, setFailure] = useState<keyof typeof FAILURES | null>(null);
  const [pages, setPages] = useState(0);
  const [at, setAt] = useState(1);
  const [zoom, setZoom] = useState(1);
  const [download, setDownload] = useState<"idle" | "busy" | "failed">("idle");
  const tell = (m: ToFrame, transfer: Transferable[] = []) => frame.current?.contentWindow?.postMessage(m, "*", transfer);
  const started = useRef(false);
  const starting = useRef<number | undefined>(undefined);
  const close = useRef(onClose);
  close.current = onClose;
  // The PDF as it was opened: an edit that puts another in the message doesn't swap it.
  const [opened] = useState(source);

  // (Before the frame can say it's ready: it says so once.)
  useLayoutEffect(() => {
    let gone = false;
    started.current = false;
    let ready!: () => void;
    const isReady = new Promise<void>((resolve) => (ready = resolve));
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow) return;
      const m = fromFrame(e.data);
      if (m?.type === "ready") {
        started.current = true;
        window.clearTimeout(starting.current);
        ready();
      } else if (m?.type === "opened") setPages(m.pages);
      else if (m?.type === "page") setAt(m.page);
      else if (m?.type === "failed") setFailure(m.why);
      else if (m?.type === "close") close.current();
    };
    window.addEventListener("message", onMessage);
    const worker = fetch(workerUrl).then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.text();
    });
    // The same for every PDF, so that asking for it says nothing of what's in this one.
    const late = new AbortController();
    const giveUp = window.setTimeout(() => late.abort(), EXTRAS_MS);
    const extras = fetch(extrasUrl, { signal: late.signal })
      .then((res) => (res.ok ? res.arrayBuffer() : null))
      .catch(() => null)
      .finally(() => window.clearTimeout(giveUp));
    Promise.all([mxcBytes(client, opened, MAX_BYTES), worker, isReady]).then(
      async ([pdf, code]) => {
        if (gone) return;
        tell({ type: "open", pdf, worker: code }, [pdf]);
        const data = await extras;
        if (!gone) tell({ type: "extras", data }, data ? [data] : []);
      },
      (e) => !gone && setFailure(e instanceof MediaTooLargeError ? "large" : "load"),
    );
    return () => {
      gone = true;
      late.abort();
      window.clearTimeout(starting.current);
      window.removeEventListener("message", onMessage);
    };
  }, [client, opened, attempt]);

  useEffect(() => {
    if (pages) tell({ type: "zoom", zoom });
  }, [zoom, pages]);

  useEffect(() => {
    const before = document.activeElement;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (before instanceof HTMLElement && before.isConnected) before.focus({ preventScroll: true });
    };
  }, []);

  async function save() {
    setDownload("busy");
    try {
      await downloadMxc(client, opened, name);
      setDownload("idle");
    } catch {
      setDownload("failed");
    }
  }

  const step = ZOOMS.indexOf(zoom);
  const shown = Math.min(at, pages);
  return createPortal(
    <div className="pdf-viewer" role="dialog" aria-modal="true" aria-label={name}>
      <div className="pdf-bar">
        <strong title={name}>{name}</strong>
        {!failure && pages > 0 && (
          <>
            <span className="pdf-place">
              {shown} / {pages}
            </span>
            <button type="button" className="icon-btn" onClick={() => setZoom(ZOOMS[step - 1])} disabled={step === 0} aria-label="Zoom out">
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M6 12h12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
            </button>
            <button type="button" className="icon-btn" onClick={() => setZoom(ZOOMS[step + 1])} disabled={step === ZOOMS.length - 1} aria-label="Zoom in">
              <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M6 12h12M12 6v12" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
            </button>
          </>
        )}
        <button type="button" className="icon-btn" onClick={save} disabled={download === "busy"} aria-label="Download">
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M12 4.5v10M7.5 10.5 12 15l4.5-4.5M5.5 19h13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
        </button>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close" autoFocus>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden><path d="M6.5 6.5l11 11M17.5 6.5l-11 11" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>
        </button>
      </div>
      {download === "failed" && (
        <p className="pdf-note" role="alert">
          The download failed. Try again.
        </p>
      )}
      {failure ? (
        <div className="pdf-note" role="alert">
          <p>{FAILURES[failure]}</p>
          {(failure === "load" || failure === "start") && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setFailure(null);
                setPages(0);
                setAt(1);
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </button>
          )}
        </div>
      ) : (
        <>
          {!pages && (
            <p className="pdf-note" role="status">
              Loading…
            </p>
          )}
          <iframe key={attempt} ref={frame} title={name} sandbox="allow-scripts" srcDoc={page} data-ready={pages > 0} onLoad={() => {
            window.clearTimeout(starting.current);
            starting.current = window.setTimeout(() => !started.current && setFailure((f) => f ?? "start"), START_MS);
          }} />
        </>
      )}
    </div>,
    document.body,
  );
}
