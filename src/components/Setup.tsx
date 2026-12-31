import { useCallback, useEffect, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { MatrixClient } from "matrix-js-sdk";
import type { GeneratedSecretStorageKey } from "matrix-js-sdk/lib/crypto-api";
import { decodeRecoveryKey } from "matrix-js-sdk/lib/crypto-api/recovery-key";
import { setUpEncryption, setupStatus, type BackupOutcome, type SetupStatus } from "../matrix/setup";
import { isNative, saveFile } from "../native";

// First-time encryption setup (setup.ts): the banner offering it, and the
// dialog that has the user save a new recovery key before anything is sent.

/**
 * Where the account stands for setup, checked again whenever `trustKind`
 * changes or on `refresh`; and whether that's known yet, which takes asking the server.
 */
export function useSetupStatus(client: MatrixClient, trustKind: string): [SetupStatus, () => void, boolean] {
  const [status, setStatus] = useState<SetupStatus>("none");
  const [round, setRound] = useState(0);
  const asks = trustKind === "no-identity" || trustKind === "verified";
  const question = `${trustKind} ${round}`;
  const [answered, setAnswered] = useState<{ client: MatrixClient; question: string } | null>(null);
  const refresh = useCallback(() => setRound((r) => r + 1), []);
  useEffect(() => {
    let current = true;
    // Not known again until this one's answer, also if it was asked before.
    setAnswered(null);
    if (!asks) {
      setStatus("none");
      return;
    }
    const answer = (s: SetupStatus) => {
      if (!current) return;
      setStatus(s);
      setAnswered({ client, question });
    };
    setupStatus(client).then(answer, () => answer("none"));
    return () => {
      current = false;
    };
  }, [client, asks, question]);
  return [status, refresh, !asks || (answered?.client === client && answered.question === question)];
}

export function SetupBanner({ status, onOpen, onDismiss }: { status: SetupStatus; onOpen(): void; onDismiss(): void }) {
  if (status === "none") return null;
  return (
    <div className="banner banner-info" role="status">
      {status === "fresh"
        ? "Encryption isn't set up for your account yet. Set it up to send and read encrypted messages."
        : status === "finish-new"
          ? "Encryption setup didn't finish: save a recovery key to keep your encryption keys safe."
          : "Encryption setup didn't finish: enter the recovery key you saved to complete it."}
      <span className="banner-actions">
        <button className="btn btn-primary btn-sm" onClick={onOpen}>
          {status === "fresh" ? "Set up encryption" : "Finish setup"}
        </button>
        <button className="btn btn-sm" onClick={onDismiss}>
          Not now
        </button>
      </span>
    </div>
  );
}

type Step =
  | { step: "intro" }
  | { step: "key"; key: GeneratedSecretStorageKey }
  | { step: "working" }
  | { step: "done"; backup: BackupOutcome };

export function SetupDialog({
  client,
  status,
  onClose,
}: {
  client: MatrixClient;
  status: SetupStatus;
  onClose(done: boolean): void;
}) {
  const [state, setState] = useState<Step>({ step: "intro" });
  const [saved, setSavedKey] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // The app is still writing the key to a file: setup waits, as a failure needs the key again.
  const [saving, setSaving] = useState(false);

  async function makeKey() {
    setError(null);
    try {
      const crypto = client.getCrypto();
      if (!crypto) throw new Error("encryption isn't running on this device");
      const k = await crypto.createRecoveryKeyFromPassphrase();
      if (!k.encodedPrivateKey) throw new Error("no key was made");
      setState({ step: "key", key: k });
    } catch (e) {
      setError(`Couldn't make a recovery key: ${(e as Error).message}`);
    }
  }

  async function run(k: GeneratedSecretStorageKey) {
    setError(null);
    setState({ step: "working" });
    try {
      const backup = await setUpEncryption(client, k);
      setState({ step: "done", backup });
    } catch (e) {
      setError((e as Error).message);
      setState(status === "finish-saved" ? { step: "intro" } : { step: "key", key: k });
    }
  }

  function submitSaved(e: FormEvent) {
    e.preventDefault();
    let privateKey: Uint8Array;
    try {
      privateKey = decodeRecoveryKey(saved.trim());
    } catch {
      setError("That doesn't look like a recovery key.");
      return;
    }
    void run({ privateKey, encodedPrivateKey: saved.trim(), keyInfo: {} } as GeneratedSecretStorageKey);
  }

  function download(text: string) {
    const file = new Blob([text + "\n"], { type: "text/plain" });
    setError(null);
    if (isNative) {
      setSaving(true);
      return void saveFile(file, "recovery-key.txt")
        .catch((e) => setError(e instanceof Error ? e.message : String(e)))
        .finally(() => setSaving(false));
    }
    const url = URL.createObjectURL(file);
    const a = document.createElement("a");
    a.href = url;
    a.download = "recovery-key.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  const working = state.step === "working";
  return createPortal(
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label="Set up encryption">
      <div className="dialog">
        <h2>Set up encryption</h2>
        {state.step === "intro" && status === "finish-saved" && (
          <form className="dialog-form" onSubmit={submitSaved}>
            <p>An earlier setup stopped part-way. Enter the recovery key you saved then to finish it.</p>
            <label>
              Recovery key
              <input
                type="password"
                autoComplete="off"
                spellCheck={false}
                value={saved}
                onChange={(e) => setSavedKey(e.target.value)}
                autoFocus
              />
            </label>
            <button className="btn btn-primary" disabled={!saved.trim()}>
              Finish setup
            </button>
          </form>
        )}
        {state.step === "intro" && status !== "finish-saved" && (
          <>
            <p>With a recovery key you can read your backed-up encrypted messages on a new device, even with no other at hand.</p>
            <p>
              Only you have it. If you lose it and every device you're signed in on, Aether can't get those messages back.
            </p>
            <p className="muted">
              Your account's encryption keys are made on this device. Your homeserver stores them, locked with the
              recovery key.
            </p>
            <button className="btn btn-primary" onClick={() => void makeKey()}>
              Make my recovery key
            </button>
          </>
        )}
        {state.step === "key" && (
          <>
            <p>Save this recovery key somewhere safe, such as a password manager. Aether won't show it again.</p>
            <code className="dialog-key" aria-label="Recovery key">
              {state.key.encodedPrivateKey}
            </code>
            <div className="dialog-choices">
              <button
                className="btn btn-sm"
                onClick={() =>
                  void navigator.clipboard.writeText(state.key.encodedPrivateKey!).then(
                    () => setCopied(true),
                    () => setError("Couldn't copy it: select and copy it instead."),
                  )
                }
              >
                {copied ? "Copied" : "Copy"}
              </button>
              <button className="btn btn-sm" disabled={saving} onClick={() => download(state.key.encodedPrivateKey!)}>
                {saving ? "Saving…" : "Download"}
              </button>
            </div>
            <label className="dialog-check">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> I've
              saved my recovery key
            </label>
            <button className="btn btn-primary" disabled={!confirmed || saving} onClick={() => void run(state.key)}>
              Set up encryption
            </button>
          </>
        )}
        {working && <p>Setting up encryption…</p>}
        {state.step === "done" && (
          <>
            <p>Encryption is set up, and this device is verified.</p>
            {state.backup === "unknown" && (
              <p className="muted">Aether couldn't check whether your message keys are backed up.</p>
            )}
            {state.backup === "none" && (
              <p className="muted">
                Your message keys aren't backed up to your homeserver: on a new device you'll read only messages sent
                after you verify it. Aether can't turn key backup on yet; Element can.
              </p>
            )}
          </>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button className="btn btn-sm" disabled={working} onClick={() => onClose(state.step === "done")} data-back>
            {state.step === "done" ? "Done" : "Cancel"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
