import { createContext, useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { KnownMembership, type MatrixClient, type MatrixEvent, type Room } from "matrix-js-sdk";
import { useClient } from "../matrix/hooks";
import { setIgnored } from "../matrix/ignore";

/** A message to report, as it was shown when Report was chosen. */
export interface Reported {
  room: Room;
  event: MatrixEvent;
  /** What's shown: the message itself, or its latest edit. */
  shown: MatrixEvent;
  /** Its ID: an edit is an event of its own, and so is what's reported. */
  shownId: string;
  name: string;
  returnFocus: HTMLElement | null;
}

/** Opens the report dialog; null where there's none. */
export const ReportContext = createContext<((what: Reported) => void) | null>(null);

/** Holds the report dialog, above the messages: it stays when the message, or its room, goes from the screen. */
export function ReportHost({ children }: { children: ReactNode }) {
  const [what, setWhat] = useState<Reported | null>(null);
  const close = useCallback(() => setWhat(null), []);
  return (
    <ReportContext.Provider value={setWhat}>
      {children}
      {what && <ReportDialog {...what} onClose={close} />}
    </ReportContext.Provider>
  );
}

/**
 * Why it can't be reported any more, if it can't. A server may take a report
 * of a deleted message and drop it, so it's asked first: sync doesn't always
 * tell that an edit was deleted.
 */
async function gone(client: MatrixClient, { room, event, shown, shownId }: Reported): Promise<string | null> {
  const deleted = "This message has been deleted, so it can't be reported.";
  const known = () => {
    if (room.getMyMembership() !== KnownMembership.Join) return "You're no longer in this room, so you can't report its messages.";
    return event.isRedacted() || shown.isRedacted() ? deleted : null;
  };
  const before = known();
  if (before) return before;
  const now = await client.fetchRoomEvent(room.roomId, shownId).catch((err: { errcode?: string }) => {
    if (err.errcode === "M_NOT_FOUND") return null;
    throw err;
  });
  if (!now) return "Your homeserver doesn't have this message any more, or won't show it to you, so it can't be reported.";
  return now.unsigned?.redacted_because ? deleted : known();
}

/**
 * Reports someone's message to your homeserver. Once that's done, offers to
 * ignore them too. It can be closed at any time, even while waiting.
 */
export function ReportDialog({ onClose, ...what }: Reported & { onClose(): void }) {
  const { room, shown, shownId, name, returnFocus } = what;
  const client = useClient();
  const titleId = useId();
  const server = client.getDomain() ?? "your homeserver";
  const dialog = useRef<HTMLDivElement>(null);
  const [reason, setReason] = useState("");
  const [state, setState] = useState<"asking" | "sending" | "sent">("asking");
  const [error, setError] = useState<string | null>(null);
  const [ignoring, setIgnoring] = useState<"no" | "busy" | "done">("no");

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (state !== "asking") return;
    setState("sending");
    setError(null);
    try {
      const why = await gone(client, what);
      if (why) {
        setError(why);
        setState("asking");
        return;
      }
      await client.reportEvent(room.roomId, shownId, -100, reason.trim());
      setState("sent");
    } catch {
      setError("Couldn't send the report. Try again.");
      setState("asking");
    }
  }

  async function ignore() {
    if (ignoring !== "no") return;
    setIgnoring("busy");
    setError(null);
    try {
      await setIgnored(client, shown.getSender()!, true);
      setIgnoring("done");
    } catch {
      setError(`Couldn't ignore ${name}. Try again.`);
      setIgnoring("no");
    }
  }

  // While it's open, focus stays in it, whatever else tries to take it (the
  // message's menu gives it back to the message as it closes, say).
  useEffect(() => {
    const box = dialog.current!;
    const items = () => [...box.querySelectorAll<HTMLElement>("input, button")];
    let last: HTMLElement = items()[0];
    last.focus();
    const onFocus = (e: FocusEvent) => {
      const to = e.target as HTMLElement;
      if (box.contains(to)) last = to;
      else if (!to.closest?.('[aria-modal="true"]')) (last.isConnected ? last : items()[0]).focus();
    };
    // First of all, so Escape closes this and nothing under it (a thread, say).
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === "Tab") {
        const all = items();
        const i = all.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        all[(i < 0 ? 0 : i + (e.shiftKey ? -1 : 1) + all.length) % all.length].focus();
      }
    };
    document.addEventListener("focusin", onFocus);
    window.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("focusin", onFocus);
      window.removeEventListener("keydown", onKey, true);
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
  }, [onClose, returnFocus]);
  // What had focus goes once it's sent, and once they're ignored.
  useEffect(() => {
    if (state === "sent") dialog.current?.querySelector<HTMLElement>("[data-close]")?.focus();
  }, [state, ignoring]);

  const problem = error && (
    <p className="form-error" role="alert">
      {error}
    </p>
  );
  return createPortal(
    <div ref={dialog} className="dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      {state === "sent" ? (
        <div className="dialog">
          <h2 id={titleId}>Reported</h2>
          <p className="muted" role="status">
            {ignoring === "done" ? `You won't see messages from ${name} any more.` : `Your report was sent to ${server}. You can also ignore ${name}: you won't see their messages in any room.`}
          </p>
          {problem}
          <div className="dialog-actions">
            {ignoring !== "done" && (
              <button type="button" className="btn btn-danger" onClick={() => void ignore()} aria-disabled={ignoring === "busy"}>
                {ignoring === "busy" ? "Ignoring…" : `Ignore ${name}`}
              </button>
            )}
            <button type="button" data-close className="btn" onClick={onClose}>
              Close
            </button>
          </div>
        </div>
      ) : (
        <form className="dialog dialog-form" onSubmit={(e) => void submit(e)}>
          <h2 id={titleId}>Report this message?</h2>
          <p className="muted">
            This tells your homeserver, {server}, which message it is and what you write here. Who sees that is up to the server.
            {shown.isEncrypted() && " The message is encrypted, so the server can't read it: say what's wrong with it."}
          </p>
          <label>
            What's wrong with it? (optional)
            <input value={reason} onChange={(e) => setReason(e.target.value)} readOnly={state === "sending"} />
          </label>
          {problem}
          <div className="dialog-actions">
            <button type="button" className="btn" onClick={onClose}>
              {state === "sending" ? "Close" : "Cancel"}
            </button>
            <button type="submit" className="btn btn-danger" aria-disabled={state === "sending"}>
              {state === "sending" ? "Sending…" : "Report"}
            </button>
          </div>
        </form>
      )}
    </div>,
    document.body,
  );
}
