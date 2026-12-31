import { useState } from "react";
import { useClient } from "../matrix/hooks";
import { saveMediaPreviewConfig, useMediaPreviewConfig, type MediaPreviewConfig, type MediaPreviews } from "../matrix/mediaPreviews";

const OPTIONS: { value: MediaPreviews; label: string }[] = [
  { value: "on", label: "In every room" },
  { value: "private", label: "Only in private rooms" },
  { value: "off", label: "Never, until I ask" },
];

/** Whether pictures show by themselves: your account's setting, for all your apps that follow it. */
export function MediaPreviewSetting() {
  const client = useClient();
  const now = useMediaPreviewConfig(client);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(patch: Partial<MediaPreviewConfig>) {
    setBusy(true);
    setError(null);
    try {
      await saveMediaPreviewConfig(client, patch);
    } catch (err) {
      setError(`Couldn't save it: ${(err as Error).message || "unknown error"}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <fieldset className="setting" disabled={busy}>
      <legend>Pictures</legend>
      <label className="field">
        <span>Show images and video previews</span>
        <select value={now.media_previews} onChange={(e) => void change({ media_previews: e.target.value as MediaPreviews })}>
          {OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label className="setting-check setting-switch">
        <span>
          Show room pictures on invites
          <small className="muted">These settings are saved to your account, for your other apps too.</small>
        </span>
        <input type="checkbox" role="switch" checked={now.invite_avatars === "on"} onChange={(e) => void change({ invite_avatars: e.target.checked ? "on" : "off" })} />
      </label>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}
