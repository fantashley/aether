import { useEffect, useId, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { previewBlob } from "../matrix/pasted";

/**
 * Shows what was pasted or dropped and asks before sending it. While `busy` (sending)
 * it stays, and `error` says why an attempt failed, so you can try again.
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
  onSend(): void;
}) {
  const titleId = useId();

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
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={onSend} disabled={busy || waiting} autoFocus>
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
