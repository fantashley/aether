import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CryptoEvent } from "matrix-js-sdk/lib/crypto-api";
import {
  DeviceError,
  PasswordNeeded,
  deletePage,
  devicesPage,
  lastUsed,
  readDevices,
  readStandings,
  renameDevice,
  signOutDevices,
  signOutPlace,
  type DeviceStanding,
  type SignOutPlace,
  type SignedInDevice,
} from "../matrix/devices";
import { useClient } from "../matrix/hooks";
import { useModal } from "./useModal";

const STANDING: Record<DeviceStanding, string> = { verified: "Verified", unverified: "Not verified", "no-keys": "No encryption" };
const nameOf = (d: SignedInDevice) => d.name ?? d.id;
const why = (err: unknown) => (err as Error)?.message || "unknown error";

/** The devices signed in to your account, in your profile. */
export function Devices({ oauth }: { oauth?: { accountUrl?: string } }) {
  const client = useClient();
  const [devices, setDevices] = useState<SignedInDevice[] | null>(null);
  const [standings, setStandings] = useState<ReadonlyMap<string, DeviceStanding>>(new Map());
  const [place, setPlace] = useState<SignOutPlace | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<{ devices: SignedInDevice[]; returnFocus: HTMLElement } | null>(null);
  const heading = useRef<HTMLLegendElement>(null);

  // How far each is trusted, apart from the list: what the badges say goes
  // at once when trust may have changed, and comes back as it's found to be.
  const ids = useRef<string[]>([]);
  const trustReads = useRef(0);
  const readTrust = useCallback(async () => {
    const mine = ++trustReads.current;
    const found = await readStandings(client, ids.current);
    if (mine === trustReads.current) setStandings(found);
  }, [client]);

  // Only the newest read lands.
  const reads = useRef(0);
  const load = useCallback(async () => {
    const mine = ++reads.current;
    try {
      const found = await readDevices(client);
      if (mine !== reads.current) return;
      setDevices(found);
      setError(null);
      ids.current = found.map((d) => d.id);
      void readTrust();
    } catch (err) {
      if (mine === reads.current) setError(`Couldn't load your devices: ${why(err)}`);
    }
  }, [client, readTrust]);

  useEffect(() => {
    let current = true;
    gone.current = false;
    void load();
    void signOutPlace(client, oauth).then((p) => current && setPlace(p));
    const me = client.getSafeUserId();
    const onTrust = () => {
      setStandings(new Map());
      void readTrust();
    };
    const onUserTrust = (user: string) => void (user === me && onTrust());
    const onDevices = (users: string[]) => {
      if (!users.includes(me)) return;
      onTrust();
      void load();
    };
    // Back from the account's site, say, where one was signed out.
    const onVisible = () => void (document.visibilityState === "visible" && load());
    client.on(CryptoEvent.DevicesUpdated, onDevices);
    client.on(CryptoEvent.KeysChanged, onTrust);
    client.on(CryptoEvent.UserTrustStatusChanged, onUserTrust);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      current = false;
      gone.current = true;
      reads.current++;
      trustReads.current++;
      client.off(CryptoEvent.DevicesUpdated, onDevices);
      client.off(CryptoEvent.KeysChanged, onTrust);
      client.off(CryptoEvent.UserTrustStatusChanged, onUserTrust);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [client, oauth, load, readTrust]);

  const gone = useRef(false);
  const closeDialog = useCallback(() => setLeaving(null), []);
  /** `shown`: its dialog is still open (it may have been closed, and another opened, meanwhile). */
  function signedOut(ids: string[], shown: boolean) {
    if (gone.current) return;
    reads.current++; // One begun before may still list them.
    setDevices((all) => all && all.filter((d) => !ids.includes(d.id)));
    if (shown) {
      setLeaving(null);
      setSignOuts((n) => n + 1);
    }
    void load();
  }

  // The button that opened the dialog went with its device.
  const [signOuts, setSignOuts] = useState(0);
  useEffect(() => {
    if (signOuts) heading.current?.focus();
  }, [signOuts]);

  const others = devices?.filter((d) => !d.current) ?? [];
  const site = place?.at === "site" && place.url ? { url: place.url, actions: place.actions } : null;
  const page = (d: SignedInDevice) => site && deletePage(site, d.id);
  return (
    <fieldset className="setting">
      <legend ref={heading} tabIndex={-1}>
        Signed-in devices
      </legend>
      {!devices && !error && <p className="muted">Loading…</p>}
      {error && (
        <p className="form-error" role="alert">
          {error}{" "}
          <button type="button" className="btn-link" onClick={() => void load()}>
            Try again
          </button>
        </p>
      )}
      {devices && (
        <ul className="device-list">
          {devices.map((d) => (
            <DeviceRow key={d.id} device={d} standing={standings.get(d.id)} onRenamed={load}>
              {d.current ? null : page(d) ? (
                <a className="btn btn-sm" href={page(d)!} target="_blank" rel="noreferrer noopener" aria-label={`Sign out ${nameOf(d)} on your account's site`}>
                  Sign out
                </a>
              ) : place?.at === "here" ? (
                <button type="button" className="btn btn-sm" aria-label={`Sign out ${nameOf(d)}`} onClick={(e) => setLeaving({ devices: [d], returnFocus: e.currentTarget })}>
                  Sign out
                </button>
              ) : null}
            </DeviceRow>
          ))}
        </ul>
      )}
      {others.length > 0 && site && (
        <p className="muted">
          Signing out happens on your account's site.{" "}
          <a href={devicesPage(site)} target="_blank" rel="noreferrer noopener">
            Manage all devices there
          </a>
        </p>
      )}
      {others.length > 0 && place?.at === "site" && !place.url && (
        <p className="muted">Your homeserver signs devices out on its own site, but Aether couldn't find where that is.</p>
      )}
      {others.length > 1 && place?.at === "here" && (
        <button type="button" className="btn btn-sm" onClick={(e) => setLeaving({ devices: others, returnFocus: e.currentTarget })}>
          Sign out all other devices
        </button>
      )}
      {leaving && <SignOutDialog {...leaving} onClose={closeDialog} onDone={signedOut} />}
    </fieldset>
  );
}

function DeviceRow({ device: d, standing, onRenamed, children }: { device: SignedInDevice; standing?: DeviceStanding; onRenamed(): Promise<void>; children: ReactNode }) {
  const client = useClient();
  // The new name being typed; null: not renaming.
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const button = useRef<HTMLButtonElement>(null);

  function stop() {
    setDraft(null);
    setError(null);
  }
  // Focus comes back to the button once the form has gone.
  const renaming = draft !== null;
  const wasRenaming = useRef(false);
  useEffect(() => {
    if (wasRenaming.current && !renaming) button.current?.focus();
    wasRenaming.current = renaming;
  }, [renaming]);
  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || draft === null) return;
    const name = draft.trim();
    if (!name || name === d.name) return stop();
    setBusy(true);
    setError(null);
    try {
      await renameDevice(client, d.id, name);
      await onRenamed();
      stop();
    } catch (err) {
      setError(`Couldn't rename it: ${why(err)}`);
    } finally {
      setBusy(false);
    }
  }

  const used = lastUsed(d);
  return (
    <li className="device">
      {draft === null ? (
        <>
          <p className="device-name">
            <strong>{nameOf(d)}</strong>
            {d.current && <span className="pill">This device</span>}
            {standing && <span className={`pill ${standing === "verified" ? "pill-ok" : ""}`}>{STANDING[standing]}</span>}
          </p>
          {used && <p className="muted">{used}</p>}
          {d.name && <p className="muted">ID: {d.id}</p>}
          <div className="device-actions">
            <button ref={button} type="button" className="btn btn-sm" aria-label={`Rename ${nameOf(d)}`} onClick={() => setDraft(d.name ?? "")}>
              Rename
            </button>
            {children}
          </div>
        </>
      ) : (
        <form
          className="dialog-form"
          onSubmit={(e) => void save(e)}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
            e.preventDefault(); // Not the whole drawer.
            if (!busy) stop();
          }}
        >
          <label>
            Device name
            <input autoFocus value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={100} autoComplete="off" readOnly={busy} />
          </label>
          <p className="muted">People you talk to may be able to see it.</p>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="device-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !draft.trim()}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className="btn btn-sm" onClick={stop} disabled={busy}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </li>
  );
}

function SignOutDialog({ devices, returnFocus, onClose, onDone }: { devices: SignedInDevice[]; returnFocus: HTMLElement; onClose(): void; onDone(ids: string[], shown: boolean): void }) {
  const client = useClient();
  const titleId = useId();
  const dialog = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Set once the server asks for the password.
  const [asked, setAsked] = useState<{ session?: string } | null>(null);
  const [password, setPassword] = useState("");
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  useModal(dialog, onClose, returnFocus);
  useEffect(() => {
    if (asked) field.current?.focus();
    // The field went, with focus in it.
    else if (!dialog.current?.contains(document.activeElement)) dialog.current?.querySelector("button")?.focus();
  }, [asked]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy || (asked && !password)) return;
    setBusy(true);
    setError(null);
    // Those named here, whatever the list says by now.
    const ids = devices.map((d) => d.id);
    setPassword(""); // Sent once, not kept.
    try {
      await signOutDevices(client, ids, asked ? { password, session: asked.session } : undefined);
      onDone(ids, open.current);
    } catch (err) {
      if (!open.current) return;
      if (err instanceof PasswordNeeded) {
        setAsked({ session: err.session });
        if (err.wrong) setError(err.message);
      } else {
        // Start over: what the server asked for may no longer stand.
        setAsked(null);
        setError(err instanceof DeviceError ? err.message : `Couldn't sign out: ${why(err)}`);
      }
    } finally {
      if (open.current) setBusy(false);
    }
  }

  const one = devices.length === 1;
  return createPortal(
    <div ref={dialog} className="dialog-backdrop" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <form className="dialog dialog-form" onSubmit={(e) => void submit(e)}>
        <h2 id={titleId}>{one ? `Sign out ${nameOf(devices[0])}?` : `Sign out ${devices.length} other devices?`}</h2>
        {!one && (
          <ul className="device-names">
            {devices.map((d) => (
              <li key={d.id}>{nameOf(d)}</li>
            ))}
          </ul>
        )}
        <p className="muted">
          {one ? "It" : "Each"} will need to sign in again. Encrypted messages only {one ? "it" : "they"} can read, with keys saved nowhere else, may be lost.
        </p>
        {asked && (
          <label>
            Your account's password
            <input ref={field} type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} readOnly={busy} />
          </label>
        )}
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>
            {busy ? "Close" : "Cancel"}
          </button>
          <button type="submit" className="btn btn-danger" aria-disabled={busy || (!!asked && !password)}>
            {busy ? "Signing out…" : "Sign out"}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
