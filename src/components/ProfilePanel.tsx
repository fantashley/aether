import { useEffect, useRef, useState, type FormEvent } from "react";
import { useClient } from "../matrix/hooks";
import { MAX_DISPLAY_NAME, refreshProfile, removeProfilePicture, saveDisplayName, saveProfilePicture, useOwnProfile } from "../matrix/profile";
import { SettingsError } from "../matrix/roomSettings";
import { BUILD, VERSION } from "../version";
import { Avatar } from "./Avatar";
import { Devices } from "./Devices";
import { KeyFiles } from "./KeyFiles";
import { ServerAdmin } from "./ServerAdmin";

function describe(err: unknown, what: string): string {
  return err instanceof SettingsError ? err.message : `Couldn't ${what}: ${(err as Error).message || "unknown error"}`;
}

/** Your profile: the name and picture everyone sees for you, the devices signed in as you, and the keys this one holds. */
export function ProfilePanel({ onClose, oauth }: { onClose(): void; oauth?: { accountUrl?: string } }) {
  const client = useClient();
  const me = client.getUserId()!;
  const profile = useOwnProfile(client);
  const panel = useRef<HTMLElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // The name field shows your current name until you edit it (null: not edited).
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState<"name" | "picture" | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  // What went wrong with the picture, and the very change to try again (none for one that can't succeed).
  const [pictureError, setPictureError] = useState<{ text: string; retry: (() => void) | null } | null>(null);
  const [saved, setSaved] = useState(false);
  const close = useRef(onClose);
  close.current = onClose;

  // Focus the drawer once, when it opens: not each time the app re-renders around it.
  // Read the profile afresh then too, in case an earlier read failed.
  useEffect(() => {
    panel.current?.focus();
    void refreshProfile(client);
    // Not while a dialog is open over it: Escape is that one's.
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !e.defaultPrevented && !document.querySelector('[aria-modal="true"]') && close.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- on opening only
  }, []);

  async function pictureChange(what: string, fn: () => Promise<void>, again: () => void) {
    setBusy("picture");
    setPictureError(null);
    try {
      await fn();
    } catch (err) {
      setPictureError({ text: describe(err, what), retry: err instanceof SettingsError ? null : again });
    } finally {
      setBusy(null);
    }
  }
  const changePicture = (file: File): void => void pictureChange("change your picture", () => saveProfilePicture(client, file), () => changePicture(file));
  const removePicture = (): void => void pictureChange("remove your picture", () => removeProfilePicture(client), removePicture);

  const name = draft ?? profile.displayName ?? "";
  const changed = draft !== null && draft.trim() !== (profile.displayName ?? "");

  async function saveName(e: FormEvent) {
    e.preventDefault();
    if (!changed || busy) return;
    setBusy("name");
    setNameError(null);
    setSaved(false);
    try {
      await saveDisplayName(client, name);
      setDraft(null);
      setSaved(true);
    } catch (err) {
      setNameError(describe(err, "change your name"));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" ref={panel} tabIndex={-1} aria-label="Profile" role="dialog">
        <header className="drawer-head">
          <h2>Profile</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close profile">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </header>
        <p className="muted">Your name and picture show in every room you're in.</p>

        <fieldset className="setting">
          <legend>Picture</legend>
          <div className="avatar-setting">
            <Avatar id={me} name={profile.displayName ?? me} mxc={profile.avatarUrl ?? undefined} size={64} />
            <span className="avatar-actions">
              <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => picker.current?.click()}>
                {busy === "picture" ? "Saving…" : "Change"}
              </button>
              {profile.avatarUrl && (
                <button type="button" className="btn btn-sm" disabled={!!busy} onClick={removePicture}>
                  Remove
                </button>
              )}
              <input
                ref={picker}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp"
                hidden
                aria-label="Choose a picture"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) changePicture(file);
                }}
              />
            </span>
          </div>
          {pictureError && (
            <p className="form-error" role="alert">
              {pictureError.text}{" "}
              {pictureError.retry && (
                <>
                  <button type="button" className="btn-link" onClick={pictureError.retry} disabled={!!busy}>
                    Try again
                  </button>{" "}
                </>
              )}
              <button type="button" className="btn-link" onClick={() => setPictureError(null)} disabled={!!busy}>
                Dismiss
              </button>
            </p>
          )}
        </fieldset>

        <form className="setting dialog-form" onSubmit={(e) => void saveName(e)}>
          <label>
            Display name
            <input
              value={name}
              onChange={(e) => {
                setDraft(e.target.value);
                setSaved(false);
              }}
              maxLength={MAX_DISPLAY_NAME * 2}
              placeholder={me}
              autoComplete="nickname"
              disabled={busy === "name"}
            />
          </label>
          <p className="muted">Your Matrix ID is {me}. It can't be changed.</p>
          <div className="dialog-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={!changed || !!busy}>
              {busy === "name" ? "Saving…" : "Save"}
            </button>
            {changed && (
              <button type="button" className="btn btn-sm" onClick={() => setDraft(null)} disabled={!!busy}>
                Cancel
              </button>
            )}
            {saved && (
              <span className="muted" role="status">
                Saved
              </span>
            )}
          </div>
          {nameError && (
            <p className="form-error" role="alert">
              {nameError}
            </p>
          )}
        </form>

        <Devices oauth={oauth} />
        <KeyFiles />
        <ServerAdmin />

        <p className="muted">
          Aether {VERSION}
          {BUILD && ` (${BUILD})`} ·{" "}
          <a href="https://github.com/fantashley/aether/releases" target="_blank" rel="noreferrer noopener">
            Release notes
          </a>
        </p>
      </aside>
    </>
  );
}
