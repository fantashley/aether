import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { MatrixClient } from "matrix-js-sdk";
import type { GeneratedSecretStorageKey } from "matrix-js-sdk/lib/crypto-api";
import { setUpEncryption, setupStatus, type SetupStatus } from "../matrix/setup";

// First-time encryption setup (setup.ts): the banner offering it, and the
// dialog that has the user save a new recovery key before anything is sent.

/** Where the account stands for setup, checked again whenever `trustKind` changes. */
export function useSetupStatus(client: MatrixClient, trustKind: string): SetupStatus {
  const [status, setStatus] = useState<SetupStatus>("none");
  useEffect(() => {
    let current = true;
    if (trustKind !== "no-identity" && trustKind !== "verified") {
      setStatus("none");
      return;
    }
    setupStatus(client).then(
      (s) => current && setStatus(s),
      () => current && setStatus("none"),
    );
    return () => {
      current = false;
    };
  }, [client, trustKind]);
  return status;
}

export function SetupBanner({ status, onOpen, onDismiss }: { status: SetupStatus; onOpen(): void; onDismiss(): void }) {
  if (status === "none") return null;
  return (
    <div className="banner banner-info" role="status">
      {status === "fresh"
        ? "Encryption isn't set up for your account yet. Set it up to send and read encrypted messages."
        : "Encryption setup didn't finish: save a recovery key to keep your encryption keys safe."}{" "}
      <button className="btn btn-primary btn-sm" onClick={onOpen}>
        {status === "fresh" ? "Set up encryption" : "Finish setup"}
      </button>{" "}
      <button className="btn btn-sm" onClick={onDismiss}>
        Not now
      </button>
    </div>
  );
}

type Step = { step: "intro" } | { step: "key"; key: GeneratedSecretStorageKey } | { step: "working" } | { step: "done" };

export function SetupDialog({ client, onClose }: { client: MatrixClient; onClose(done: boolean): void }) {
  const [state, setState] = useState<Step>({ step: "intro" });
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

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
      await setUpEncryption(client, k);
      setState({ step: "done" });
    } catch (e) {
      setError((e as Error).message);
      setState({ step: "key", key: k });
    }
  }

  function download(text: string) {
    const url = URL.createObjectURL(new Blob([text + "\n"], { type: "text/plain" }));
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
        {state.step === "intro" && (
          <>
            <p>
              This makes your account's encryption keys on this device and keeps them in your homeserver's secret
              storage, locked with a recovery key that only you have. Your message keys are backed up the same way.
            </p>
            <p>You'll need the recovery key to read your messages on a new device when no other is at hand.</p>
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
              <button className="btn btn-sm" onClick={() => download(state.key.encodedPrivateKey!)}>
                Download
              </button>
            </div>
            <label className="dialog-check">
              <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} /> I've saved my
              recovery key
            </label>
            <button className="btn btn-primary" disabled={!saved} onClick={() => void run(state.key)}>
              Set up encryption
            </button>
          </>
        )}
        {working && <p>Setting up encryption…</p>}
        {state.step === "done" && <p>Encryption is set up, and this device is verified.</p>}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button className="btn btn-sm" disabled={working} onClick={() => onClose(state.step === "done")}>
            {state.step === "done" ? "Done" : "Cancel"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
