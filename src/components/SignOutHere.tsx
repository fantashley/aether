import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { MatrixClient } from "matrix-js-sdk";
import { keysAtRisk, type KeysAtRisk } from "../matrix/keysAtRisk";
import { checkRecoveryKey } from "../matrix/verification";
import { useModal } from "./useModal";

/** While keys are still being backed up, how often to look again. */
const AGAIN_MS = 3_000;

/** The backup and the stored secrets that your recovery key was seen to open. */
type Checked = Awaited<ReturnType<typeof checkRecoveryKey>>;
const covers = (checked: Checked | null, risk: KeysAtRisk) => risk.kind === "backed-up" && checked?.version === risk.version && checked.recovery === risk.recovery;

/** What to say of it: no more than was seen. */
function explain(risk: KeysAtRisk, checked: Checked | null): { text: string; tone: "calm" | "warning" } {
  switch (risk.kind) {
    case "nothing":
      return { text: "You'll need to sign in again to use Aether here.", tone: "calm" };
    case "backed-up":
      if (covers(checked, risk))
        return {
          text: "Your recovery key opens your message backup, and this device has sent all its keys there. Aether can't check that the backup still has every one, or that the rest of your recovery details are right, so if you can, stay signed in on another device until you've signed in again.",
          tone: "calm",
        };
      if (risk.recovery)
        return {
          text: "This device has backed up the keys to your encrypted messages. To read them after signing in again, you'll need your recovery key. If you don't have the right one, you could lose them, so check it before you sign out.",
          tone: "warning",
        };
      return {
        text: "This device has backed up the keys to your encrypted messages, but you have no working recovery key. Another device where you're signed in may be able to open the backup, but Aether can't tell from here. If none can, you won't be able to read them again.",
        tone: "warning",
      };
    case "unfinished":
      return {
        text: `The keys to your encrypted messages are still being backed up, with ${risk.left.toLocaleString()} to go. If you sign out now, you may never be able to read some messages again.`,
        tone: "warning",
      };
    case "locked":
      return { text: "Your encrypted messages are backed up, but you have no recovery key and no other verified device to open the backup with. If you sign out, you won't be able to read them again.", tone: "warning" };
    case "not-backed-up":
      return { text: "The keys to your encrypted messages aren't being backed up from this device. If you sign out, messages that only this device can read will be lost. Element can turn key backup on.", tone: "warning" };
    case "unknown":
      return { text: "Aether couldn't make sure that your encrypted messages are backed up. If they aren't, signing out loses the ones only this device can read.", tone: "warning" };
  }
}

/** Asks before signing out here, saying what it would do to your encrypted messages. */
export function SignOutHere({ client, returnFocus, onCancel, onSignOut }: { client: MatrixClient | null; returnFocus: HTMLElement | null; onCancel(): void; onSignOut(): void }) {
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const [risk, setRisk] = useState<KeysAtRisk | null>(null);
  const [checked, setChecked] = useState<Checked | null>(null);
  const [confirming, setConfirming] = useState(false);
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  useModal(dialog, onCancel, returnFocus);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setRisk(null);
    const look = async () => {
      const found = await keysAtRisk(client);
      if (!current) return;
      setRisk(found);
      if (found.kind === "unfinished") timer = setTimeout(() => void look(), AGAIN_MS);
    };
    void look();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [client]);

  const said = risk && explain(risk, checked);

  // The app went on syncing while this was open. What it said is looked at
  // again, and you're asked again if that's no longer how it is; there's no
  // need when it already said that messages would be lost.
  async function confirm() {
    if (!risk || confirming) return;
    if (risk.kind !== "nothing" && risk.kind !== "backed-up") return onSignOut();
    setConfirming(true);
    const now = await keysAtRisk(client);
    if (!open.current) return;
    if (JSON.stringify(now) === JSON.stringify(risk)) return onSignOut();
    setRisk(now);
    setConfirming(false);
  }

  function onChecked(now: Checked) {
    setChecked(now);
    // Not what was looked at: the backup or the key was replaced since, so look again.
    if (risk && !covers(now, risk)) void keysAtRisk(client).then((now) => open.current && setRisk(now));
  }

  return createPortal(
    <div ref={dialog} className="dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="dialog">
        <h2 id={titleId}>Sign out of Aether here?</h2>
        <p className={said?.tone === "warning" ? "form-error" : "muted"} role="status">
          {said ? said.text : "Checking that your encrypted messages are backed up…"}
        </p>
        {said?.tone === "warning" && client && <p className="muted">You can also save this device's keys to a file first: open your profile and choose "Export keys".</p>}
        {risk?.kind === "backed-up" && risk.recovery && !covers(checked, risk) && client && <KeyCheck client={client} onChecked={onChecked} />}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="btn btn-danger" onClick={() => void confirm()} disabled={!said || confirming}>
            {confirming ? "Checking…" : !risk || risk.kind === "nothing" ? "Sign out" : "Sign out anyway"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Lets you make sure that the recovery key you have is the right one, while this device can still help. */
function KeyCheck({ client, onChecked }: { client: MatrixClient; onChecked(checked: Checked): void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function check(e: FormEvent) {
    e.preventDefault();
    if (busy || !typed.trim()) return;
    setBusy(true);
    setError(null);
    try {
      onChecked(await checkRecoveryKey(client, typed));
      setTyped("");
    } catch (err) {
      setError((err as Error).message || "Couldn't check it.");
    } finally {
      setBusy(false);
    }
  }

  if (!open)
    return (
      <button type="button" className="btn btn-sm" onClick={() => setOpen(true)}>
        Check my recovery key
      </button>
    );
  return (
    <form className="dialog-form" onSubmit={(e) => void check(e)}>
      <label>
        Recovery key or phrase
        <input autoFocus type="password" autoComplete="off" spellCheck={false} value={typed} onChange={(e) => setTyped(e.target.value)} readOnly={busy} />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button type="submit" className="btn btn-sm" disabled={!typed.trim() || busy}>
        {busy ? "Checking…" : "Check"}
      </button>
    </form>
  );
}
