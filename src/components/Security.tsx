import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { createPortal } from "react-dom";
import type { MatrixClient } from "matrix-js-sdk";
import { useDeviceTrust } from "../matrix/verification";
import { securityFor, type Dialog } from "../matrix/security";
import { useModal } from "./useModal";
import { SetupBanner, SetupDialog, useSetupStatus } from "./Setup";
import { NotificationOffer } from "./NotificationsPanel";

// This device's place in the account's encryption: a banner while it isn't
// verified, the dialog to verify it, and the key backup restore after. The
// state lives in the client's Security controller (security.ts).

export function SecurityBanner({ client }: { client: MatrixClient }) {
  const security = securityFor(client);
  const state = useSyncExternalStore(
    useCallback((fn: () => void) => security.subscribe(fn), [security]),
    () => security.get(),
  );
  const onRecheck = useCallback((fn: () => void) => security.onRecheck(fn), [security]);
  const trust = useDeviceTrust(client, onRecheck);
  const [dismissed, setDismissed] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const [setup, refreshSetup] = useSetupStatus(client, trust.kind);

  useEffect(() => security.setVerified(trust.kind === "verified"), [security, trust.kind]);

  const restore = state.restore;
  const notice =
    trust.kind === "checking" ||
    trust.kind === "unverified" ||
    // Its status takes a moment longer: until then, setup is going to be offered.
    (!dismissed && (setup !== "none" || trust.kind === "no-identity")) ||
    settingUp ||
    !!restore ||
    !!state.dialog;
  return (
    <>
      {trust.kind === "unverified" && (
        <div className="banner banner-info" role="status">
          This device isn't verified yet, so it can't read your earlier encrypted messages.
          <button className="btn btn-primary btn-sm" onClick={() => security.open()}>
            Verify this device
          </button>
        </div>
      )}
      {!dismissed && !settingUp && (
        <SetupBanner status={setup} onOpen={() => setSettingUp(true)} onDismiss={() => setDismissed(true)} />
      )}
      {settingUp && (
        <SetupDialog
          client={client}
          status={setup}
          onClose={() => {
            setSettingUp(false);
            refreshSetup();
            security.recheckTrust();
          }}
        />
      )}
      {restore && (
        <div className="banner banner-info" role="status">
          {restore.state === "running" ? (
            restore.progress ? (
              `Restoring your message keys: ${restore.progress.done} of ${restore.progress.total}…`
            ) : (
              "Restoring your message keys…"
            )
          ) : (
            <>
              Couldn't restore your message keys: {restore.error}
              <button className="btn btn-sm" onClick={() => void security.restore()}>
                Try again
              </button>
            </>
          )}
        </div>
      )}
      {/* One thing at a time. */}
      {!notice && <NotificationOffer />}
      {state.dialog &&
        createPortal(
          <VerifyDialog
            dialog={state.dialog}
            error={state.error}
            recovery={trust.kind === "unverified" ? trust.recovery : true}
            security={security}
          />,
          document.body,
        )}
    </>
  );
}

function VerifyDialog({
  dialog,
  error,
  recovery,
  security,
}: {
  dialog: Dialog;
  error: string | null;
  recovery: boolean;
  security: ReturnType<typeof securityFor>;
}) {
  const finished = dialog.step === "done" || dialog.step === "recovered";
  const box = useRef<HTMLDivElement>(null);
  // Another device can open this, over whatever is being done here: the
  // keyboard is this dialog's then. Escape doesn't end a verification.
  const [before] = useState(() => document.activeElement as HTMLElement | null);
  useModal(box, null, before, "dialog");
  return (
    <div ref={box} tabIndex={-1} className="dialog-backdrop" role="dialog" aria-modal="true" aria-label="Verify this device">
      <div className="dialog">
        <h2>Verify this device</h2>
        <Step dialog={dialog} recovery={recovery} security={security} />
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button className="btn btn-sm" disabled={security.busy} onClick={() => security.dismiss()}>
            {finished ? "Done" : "Close"}
          </button>
        </div>
      </div>
    </div>
  );
}

function Step({
  dialog,
  recovery,
  security,
}: {
  dialog: Dialog;
  recovery: boolean;
  security: ReturnType<typeof securityFor>;
}) {
  switch (dialog.step) {
    case "choose":
      return (
        <>
          <p>Verifying lets this device read your encrypted messages, and lets others trust it.</p>
          <div className="dialog-choices">
            <button className="btn btn-primary" onClick={() => void security.verifyWithDevice()}>
              Use another device
            </button>
            {recovery && (
              <button className="btn" onClick={() => security.chooseRecovery()}>
                Use your recovery key
              </button>
            )}
          </div>
          {!recovery && (
            <p className="muted">Your account has no recovery key set up, so verify from another device where you're signed in.</p>
          )}
        </>
      );
    case "asking":
      return <p>Asking your other devices…</p>;
    case "waiting":
      return (
        <p>
          {dialog.incoming
            ? "Waiting for your other device…"
            : "Open Element (or another app where you're signed in) on another device, and accept the request there."}
        </p>
      );
    case "incoming":
      return (
        <>
          <p>Another of your devices wants to verify this one.</p>
          <div className="dialog-choices">
            <button className="btn btn-primary" disabled={dialog.accepting} onClick={() => void security.accept()}>
              {dialog.accepting ? "Accepting…" : "Start verifying"}
            </button>
            <button className="btn" onClick={() => security.dismiss()}>
              Decline
            </button>
          </div>
        </>
      );
    case "ready":
      return (
        <>
          <p>Both devices are ready.</p>
          <button className="btn btn-primary" disabled={dialog.starting} onClick={() => void security.startSas()}>
            {dialog.starting ? "Starting…" : "Compare emoji"}
          </button>
        </>
      );
    case "emoji":
      if (!dialog.emoji) return <p>The other device can't compare emoji. Verify from a device that can.</p>;
      return (
        <>
          <p>Check that these appear on your other device, in the same order.</p>
          <ol className="sas-emoji" aria-label="Emoji to compare">
            {dialog.emoji.map(([e, name], i) => (
              <li key={i}>
                <span className="sas-glyph" aria-hidden>
                  {e}
                </span>
                <span className="sas-name">{name}</span>
              </li>
            ))}
          </ol>
          {dialog.answered ? (
            <p>Waiting for your other device to confirm…</p>
          ) : (
            <div className="dialog-choices">
              <button className="btn btn-primary" onClick={() => void security.confirmSas()}>
                They match
              </button>
              <button className="btn" onClick={() => security.mismatchSas()}>
                They don't match
              </button>
            </div>
          )}
        </>
      );
    case "done":
      return <p>This device is verified. Its message keys will arrive from your other devices and your key backup.</p>;
    case "canceled":
      return (
        <>
          <p className="form-error">{dialog.reason}</p>
          <button className="btn" onClick={() => void security.verifyWithDevice()}>
            Try again
          </button>
        </>
      );
    case "recovery":
      return <RecoveryForm busy={dialog.busy} onSubmit={(v) => void security.recover(v)} />;
    case "recovered":
      return (
        <>
          <p>This device is verified.</p>
          {dialog.backupError && (
            <>
              <p className="form-error">Couldn't get your key backup's key: {dialog.backupError}</p>
              <button className="btn" onClick={() => security.chooseRecovery()}>
                Try again
              </button>
            </>
          )}
        </>
      );
  }
}

function RecoveryForm({ busy, onSubmit }: { busy: boolean; onSubmit(value: string): void }) {
  const [value, setValue] = useState("");
  function submit(e: FormEvent) {
    e.preventDefault();
    onSubmit(value);
  }
  return (
    <form onSubmit={submit} className="dialog-form">
      <label>
        Recovery key or phrase
        <input
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={value}
          disabled={busy}
          onChange={(e) => setValue(e.target.value)}
          autoFocus
        />
      </label>
      <p className="muted">It stays on this device, only while it's used, and is never sent to your homeserver.</p>
      <button className="btn btn-primary" disabled={busy || !value.trim()}>
        {busy ? "Verifying…" : "Verify"}
      </button>
    </form>
  );
}
