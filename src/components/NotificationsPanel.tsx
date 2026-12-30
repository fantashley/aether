import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { notificationsOn, notificationsSupported, notificationsUndecided, onNotificationSetting, setNotifications } from "../matrix/notify";
import { usePushFailed } from "../matrix/push";
import { deviceName, isIOSApp, isMobileApp } from "../native";

/** Notification settings, in their own drawer beside Appearance. */
export function NotificationsPanel({ onClose }: { onClose(): void }) {
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <>
      <div className="drawer-scrim" onClick={onClose} />
      <aside className="drawer" ref={panel} tabIndex={-1} aria-label="Notifications" role="dialog">
        <header className="drawer-head">
          <h2>Notifications</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close notification settings">
            <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
          </button>
        </header>

        <NotificationSetting />
      </aside>
    </>
  );
}

/** Offers to turn notifications on, once in each browser or app: they're off until then. */
export function NotificationOffer() {
  const undecided = useSyncExternalStore(onNotificationSetting, notificationsUndecided);
  if (!undecided) return null;
  return (
    <div className="banner banner-info" role="status">
      {isMobileApp && !isIOSApp
        ? "Get notified about direct messages, mentions and invites while Aether is open?"
        : "Get notified about direct messages, mentions and invites?"}
      <span className="banner-actions">
        <button className="btn btn-primary btn-sm" onClick={() => void setNotifications(true)}>
          Turn on
        </button>
        <button className="btn btn-sm" title="You can turn them on later under Notifications" onClick={() => void setNotifications(false)}>
          Not now
        </button>
      </span>
    </div>
  );
}

/** Whether the browser refuses notifications for this site. */
const refused = () => typeof Notification !== "undefined" && Notification.permission === "denied";

export function NotificationSetting() {
  const supported = notificationsSupported();
  const [on, setOn] = useState(notificationsOn);
  const pushFailed = usePushFailed();
  // Shown after a refused attempt, and again later while it stays refused.
  const [blocked, setBlocked] = useState(() => supported && refused() && localStorage.getItem("aether.notifications") !== null);
  return (
    <fieldset className="setting">
      <legend>Notifications</legend>
      {supported ? (
        <label className="dialog-check">
          <input
            type="checkbox"
            checked={on}
            onChange={async (e) => {
              // Read before awaiting: React puts a controlled checkbox back once this returns.
              const wanted = e.target.checked;
              const now = await setNotifications(wanted);
              setOn(now);
              setBlocked(wanted && !now && refused());
            }}
          />{" "}
          {isIOSApp ? "Notifications" : isMobileApp ? "Notifications, while Aether is open," : "Desktop notifications"} for messages your notification settings cover (direct messages and mentions, by default), and for invites
        </label>
      ) : (
        <p className="muted">This browser can't show notifications from Aether.</p>
      )}
      {isIOSApp && on && (
        <p className="muted">
          {pushFailed
            ? "Notifications can't be set up for when Aether isn't open. It tries again when you're back online or open Aether."
            : "While Aether isn't open, they only say which room there's a new message in. In an encrypted group that's for every message, as your homeserver can't see who is mentioned. For fewer, choose “Notify for mentions only” in the group's menu: its mentions then notify you only while Aether is open."}
        </p>
      )}
      {on && deviceName() === "Aether (Mac)" && (
        <p className="muted">If none appear, allow Aether in System Settings → Notifications, and check that no Focus is on.</p>
      )}
      {blocked && <p className="muted">Your browser blocks notifications for this site. Allow them in its site settings.</p>}
    </fieldset>
  );
}
