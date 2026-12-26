import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { cleanPhoto, type Cleaned } from "../matrix/cleanPhoto";
import { previewBlob } from "../matrix/pasted";

/**
 * Shows what was pasted or dropped and asks before sending it. While `busy` (sending)
 * it stays, and `error` says why an attempt failed, so you can try again. Says
 * whether they hold details such as where they were taken, and what becomes of those.
 */
export function SendFilesDialog({
  files,
  busy,
  waiting = false,
  error,
  onCancel,
  onSend,
}: {
  files: File[];
  busy: boolean;
  /** Not yet: the app is still catching up. */
  waiting?: boolean;
  error: string | null;
  onCancel(): void;
  /** The files as they're to be sent: without the details in them, unless you chose to keep those. */
  onSend(ready: File[]): void;
}) {
  const titleId = useId();
  const [strip, setStrip] = useState(true);
  // What was found in them; none while still looking, a moment at most.
  const [looked, setLooked] = useState<{ files: File[]; found: Cleaned[] } | null>(null);
  useEffect(() => {
    let current = true;
    void Promise.all(files.map(cleanPhoto)).then((found) => current && setLooked({ files, found }));
    return () => {
      current = false;
    };
  }, [files]);
  const found = looked?.files === files ? looked.found : null;
  const removable = !!found?.some((c, i) => c.file !== files[i]);

  // Escape closes the dialog and nothing under it (a thread, say): handled
  // here first when focus is inside, and on the page otherwise.
  function onDialogKey(e: ReactKeyboardEvent) {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    if (!busy) onCancel();
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      if (!busy) onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel, busy]);

  const what = files.every((f) => f.type.startsWith("image/")) ? "image" : "file";
  return (
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={onDialogKey}>
      <div className="dialog send-files">
        <h2 id={titleId}>{files.length === 1 ? `Send this ${what}?` : `Send these ${files.length} ${what}s?`}</h2>
        <ul>
          {files.map((f, i) => (
            <li key={i}>
              <Preview file={f} />
            </li>
          ))}
        </ul>
        {removable && (
          <label className="setting-check">
            <input type="checkbox" checked={strip} onChange={(e) => setStrip(e.target.checked)} disabled={busy} />
            <span>
              Remove photo details
              <small className="muted">
                Such as where and when it was taken.
                {found?.some((c) => c.lostHdr) && " HDR photos lose their extra brightness."}
                {found?.some((c) => c.lostExtra) && " This also removes extra data after the picture, which may include video or another image."}
              </small>
            </span>
          </label>
        )}
        {found?.some((c) => c.mayTell) && (
          <p className="muted" role="note">
            {files.length === 1 ? "This file" : "One of these files"} may say where and when it was taken, and Aether can't remove that from it.
          </p>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => found && onSend(strip ? found.map((c) => c.file) : files)} aria-disabled={!found || undefined} disabled={busy || waiting} autoFocus>
            {busy ? "Sending…" : waiting ? "Catching up…" : "Send"}
          </button>
        </div>
      </div>
    </div>
  );
}

/** The image itself, or the name of a file that isn't one (or can't be shown here). */
function Preview({ file }: { file: File }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    const image = previewBlob(file);
    if (!image) return setUrl(null);
    const made = URL.createObjectURL(image);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file]);
  if (url && !failed) return <img src={url} alt={file.name} onError={() => setFailed(true)} />;
  return <span>{file.name}</span>;
}
