import { useEffect, useRef, useState, type FormEvent } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { CryptoEvent, type VerificationRequest } from "matrix-js-sdk/lib/crypto-api";
import {
  RecoveryError,
  followVerification,
  restoreBackup,
  unlockWithRecovery,
  useDeviceTrust,
  type RestoreProgress,
  type VerificationView,
} from "../matrix/verification";

// This device's place in the account's encryption: a banner while it isn't
// verified, the dialogs to verify it, and restoring the key backup after.

export function SecurityBanner({ client }: { client: MatrixClient }) {
  const [trust, recheck] = useDeviceTrust(client);
  const [dialog, setDialog] = useState<null | { incoming?: VerificationRequest }>(null);
  const [dismissed, setDismissed] = useState(false);
  const restore = useBackupRestore(client, trust.kind === "verified");

  // Another of your devices asks to verify this one.
  useEffect(() => {
    const onRequest = (request: VerificationRequest) => {
      if (request.isSelfVerification && !request.initiatedByMe) setDialog({ incoming: request });
    };
    client.on(CryptoEvent.VerificationRequestReceived, onRequest);
    return () => void client.off(CryptoEvent.VerificationRequestReceived, onRequest);
  }, [client]);

  const close = () => {
    setDialog(null);
    recheck();
  };

  return (
    <>
      {trust.kind === "unverified" && (
        <div className="banner banner-info" role="status">
          This device isn't verified yet, so it can't read your earlier encrypted messages.{" "}
          <button className="btn btn-primary btn-sm" onClick={() => setDialog({})}>
            Verify this device
          </button>
        </div>
      )}
      {trust.kind === "no-identity" && !dismissed && (
        <div className="banner banner-info" role="status">
          Encryption isn't set up for your account yet. Set it up once in Element, then verify Aether from there.{" "}
          <button className="btn btn-sm" onClick={() => setDismissed(true)}>
            Dismiss
          </button>
        </div>
      )}
      {restore && (
        <div className="banner banner-info" role="status">
          {restore.state === "running"
            ? restore.progress
              ? `Restoring your message keys: ${restore.progress.done} of ${restore.progress.total}…`
              : "Restoring your message keys…"
            : restore.state === "failed"
              ? `Couldn't restore your message keys: ${restore.error}`
              : null}
        </div>
      )}
      {dialog && (
        <VerifyDialog
          client={client}
          incoming={dialog.incoming}
          recovery={trust.kind === "unverified" && trust.recovery}
          onClose={close}
        />
      )}
    </>
  );
}

type Restore = { state: "running"; progress: RestoreProgress } | { state: "failed"; error: string } | null;

/**
 * Once this device is verified, restore the key backup: when it becomes
 * verified, and again whenever the backup's key arrives (from secret
 * storage, or sent by the device that verified this one).
 */
function useBackupRestore(client: MatrixClient, verified: boolean): Restore {
  const [restore, setRestore] = useState<Restore>(null);
  const running = useRef(false);
  useEffect(() => {
    if (!verified) return;
    let current = true;
    const run = async () => {
      if (running.current) return;
      running.current = true;
      try {
        setRestore({ state: "running", progress: null });
        await restoreBackup(client, (progress) => current && setRestore({ state: "running", progress }));
        if (current) setRestore(null);
      } catch (err) {
        if (current) setRestore({ state: "failed", error: (err as Error).message ?? String(err) });
      } finally {
        running.current = false;
      }
    };
    void run();
    const onKey = () => void run();
    client.on(CryptoEvent.KeyBackupDecryptionKeyCached, onKey);
    return () => {
      current = false;
      client.off(CryptoEvent.KeyBackupDecryptionKeyCached, onKey);
    };
  }, [client, verified]);
  return restore;
}

function VerifyDialog({
  client,
  incoming,
  recovery,
  onClose,
}: {
  client: MatrixClient;
  incoming?: VerificationRequest;
  recovery: boolean;
  onClose(): void;
}) {
  const [mode, setMode] = useState<"choose" | "device" | "recovery">(incoming ? "device" : "choose");
  const [request, setRequest] = useState<VerificationRequest | null>(incoming ?? null);
  const [error, setError] = useState<string | null>(null);

  // Leaving while a verification is under way cancels it.
  const open = useRef<VerificationRequest | null>(null);
  open.current = request;
  useEffect(
    () => () => {
      const r = open.current;
      if (r && r.pending) void r.cancel().catch(() => {});
    },
    [],
  );

  async function startWithDevice() {
    setError(null);
    setMode("device");
    try {
      setRequest(await client.getCrypto()!.requestOwnUserVerification());
    } catch (err) {
      setError(`Couldn't ask your other devices: ${(err as Error).message}`);
    }
  }

  return (
    <div className="dialog-backdrop" role="dialog" aria-modal="true" aria-label="Verify this device">
      <div className="dialog">
        <h2>Verify this device</h2>
        {mode === "choose" && (
          <>
            <p>Verifying lets this device read your encrypted messages, and lets others trust it.</p>
            <div className="dialog-choices">
              <button className="btn btn-primary" onClick={() => void startWithDevice()}>
                Use another device
              </button>
              {recovery && (
                <button className="btn" onClick={() => setMode("recovery")}>
                  Use your recovery key
                </button>
              )}
            </div>
            {!recovery && (
              <p className="muted">
                Your account has no recovery key set up, so verify from another device where you're signed in.
              </p>
            )}
          </>
        )}
        {mode === "device" && request && <DeviceVerification request={request} onDone={onClose} />}
        {mode === "device" && !request && !error && <p>Asking your other devices…</p>}
        {mode === "recovery" && <RecoveryForm client={client} onDone={onClose} />}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

function DeviceVerification({ request, onDone }: { request: VerificationRequest; onDone(): void }) {
  const [view, setView] = useState<VerificationView | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => followVerification(request, setView), [request]);

  if (!view) return null;
  switch (view.step) {
    case "incoming":
      return (
        <>
          <p>Another of your devices wants to verify this one.</p>
          <div className="dialog-choices">
            <button className="btn btn-primary" disabled={busy} onClick={() => (setBusy(true), void request.accept())}>
              Start verifying
            </button>
            <button className="btn" onClick={() => void request.cancel().catch(() => {})}>
              Decline
            </button>
          </div>
        </>
      );
    case "waiting":
      return (
        <p>
          {request.initiatedByMe
            ? "Open Element (or another app where you're signed in) on another device, and accept the request there."
            : "Waiting for your other device…"}
        </p>
      );
    case "ready":
      return (
        <>
          <p>Both devices are ready.</p>
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void request.startVerification("m.sas.v1").catch(() => setBusy(false));
            }}
          >
            Compare emoji
          </button>
        </>
      );
    case "emoji":
      return <EmojiCompare sas={view.sas} />;
    case "done":
      return (
        <>
          <p>This device is verified. Its message keys will arrive from your other devices and your key backup.</p>
          <button className="btn btn-primary" onClick={onDone}>
            Done
          </button>
        </>
      );
    case "cancelled":
      return <p className="form-error">{view.reason}</p>;
  }
}

function EmojiCompare({ sas }: { sas: Extract<VerificationView, { step: "emoji" }>["sas"] }) {
  const [answered, setAnswered] = useState(false);
  const emoji = sas.sas.emoji;
  if (!emoji) return <p>The other device can't compare emoji. Verify from a device that can.</p>;
  return (
    <>
      <p>Check that these appear on your other device, in the same order.</p>
      <ol className="sas-emoji" aria-label="Emoji to compare">
        {emoji.map(([e, name], i) => (
          <li key={i}>
            <span className="sas-glyph" aria-hidden>
              {e}
            </span>
            <span className="sas-name">{name}</span>
          </li>
        ))}
      </ol>
      {answered ? (
        <p>Waiting for your other device to confirm…</p>
      ) : (
        <div className="dialog-choices">
          <button className="btn btn-primary" onClick={() => (setAnswered(true), void sas.confirm())}>
            They match
          </button>
          <button className="btn" onClick={() => (setAnswered(true), sas.mismatch())}>
            They don't match
          </button>
        </div>
      )}
    </>
  );
}

function RecoveryForm({ client, onDone }: { client: MatrixClient; onDone(): void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await unlockWithRecovery(client, value);
      setValue("");
      onDone();
    } catch (err) {
      setError(err instanceof RecoveryError ? err.message : `Couldn't verify: ${(err as Error).message}`);
    } finally {
      setBusy(false);
    }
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
          onChange={(e) => setValue(e.target.value)}
          autoFocus
        />
      </label>
      <p className="muted">It stays on this device, only while it's used, and is never sent to your homeserver.</p>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <button className="btn btn-primary" disabled={busy || !value.trim()}>
        {busy ? "Verifying…" : "Verify"}
      </button>
    </form>
  );
}
