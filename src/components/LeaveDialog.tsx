import { useEffect, type ReactNode } from "react";

/**
 * Asks before leaving a room. While `busy` (leaving) its Leave button is
 * disabled, and `error` says why an attempt failed, so you can try again.
 */
export function LeaveDialog({
  name,
  onCancel,
  onLeave,
  busy = false,
  error = null,
  text = "You'll stop getting its messages. To come back to a private room, someone will have to invite you again.",
  children,
}: {
  name: string;
  onCancel(): void;
  onLeave(): void;
  busy?: boolean;
  error?: string | null;
  /** What leaving means, under the title. */
  text?: string;
  /** Choices about leaving, under the text. */
  children?: ReactNode;
}) {
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // Handled here: a drawer under the dialog stays open. While leaving
      // it can't be dismissed, so the outcome is never hidden.
      e.preventDefault();
      if (!busy) onCancel();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel, busy]);
  return (
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label={`Leave ${name}?`}>
      <div className="dialog">
        <h2>Leave {name}?</h2>
        <p className="muted">{text}</p>
        {children}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button className="btn" onClick={onCancel} disabled={busy} autoFocus>
            Cancel
          </button>
          <button className="btn btn-danger" onClick={onLeave} disabled={busy}>
            {busy ? "Leaving…" : "Leave"}
          </button>
        </div>
      </div>
    </div>
  );
}
