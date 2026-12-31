import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { notificationsOn, notificationsSupported, notificationsUndecided, onNotificationSetting, setNotifications } from "../matrix/notify";
import { usePushFailed } from "../matrix/push";
import { Measure } from "./Measure";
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
        {isIOSApp && <Measure />}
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
  const mac = on && deviceName() === "Aether (Mac)";
  return (
    <>
      <fieldset className="setting">
        <legend>Notifications</legend>
        {supported ? (
          <label className="setting-check setting-switch">
            <span>
              {isIOSApp ? "Allow notifications" : isMobileApp ? "Notify me while Aether is open" : "Desktop notifications"}
              <small className="muted">Messages and invites, from every room unless you've chosen otherwise.</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              checked={on}
              onChange={async (e) => {
                // Read before awaiting: React puts a controlled checkbox back once this returns.
                const wanted = e.target.checked;
                const now = await setNotifications(wanted);
                setOn(now);
                setBlocked(wanted && !now && refused());
              }}
            />
          </label>
        ) : (
          <p className="muted">This browser can't show notifications from Aether.</p>
        )}
        {mac && <p className="muted">If none appear, allow Aether in System Settings → Notifications, and check that no Focus is on.</p>}
        {blocked && <p className="muted">Your browser blocks notifications for this site. Allow them in its site settings.</p>}
      </fieldset>
      {isIOSApp && on && (
        <fieldset className="setting">
          <legend>While Aether isn't open</legend>
          <p className="muted">
            {pushFailed
              ? "Notifications can't be set up for this yet. Aether tries again when you're back online or open it."
              : "Notifications say which room has a new message, but not what it says. An encrypted group set to mentions only can't notify you then, as your homeserver can't see who is mentioned."}
          </p>
        </fieldset>
      )}
      {on && (
        <fieldset className="setting">
          <legend>One room at a time</legend>
          <p className="muted">
            {isMobileApp ? "Press and hold a room in the list" : "Right-click a room in the list, or press and hold it on a touch screen,"} to choose between all its
            messages and mentions only.
          </p>
        </fieldset>
      )}
    </>
  );
}
