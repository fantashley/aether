import { useEffect, useState, useSyncExternalStore } from "react";
import { SyncState } from "matrix-js-sdk";

/**
 * How long a lost connection goes unremarked: opening the app reconnects as
 * a matter of course, and what's on screen can be read meanwhile (#223).
 */
export const LOST_AFTER_MS = 15_000;

type Notice = "none" | "lost" | "offline";

function subscribeOnline(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}
/** Whether the device says it's online, kept up to date. */
function useOnline(): boolean {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine !== false);
}

/**
 * What to say while sync reconnects, or hasn't caught up since the app
 * opened (`live` false): nothing, until it's gone on a while.
 * Then that the device is offline, if it says so, or that the connection is lost.
 */
export function useConnectionNotice(sync: SyncState | null, live = true): Notice {
  const reconnecting = sync === SyncState.Reconnecting || sync === SyncState.Error || !live;
  const online = useOnline();
  // Whether this reconnect has gone on a while.
  const [long, setLong] = useState(false);
  useEffect(() => {
    setLong(false);
    if (!reconnecting) return;
    const timer = window.setTimeout(() => setLong(true), LOST_AFTER_MS);
    return () => window.clearTimeout(timer);
  }, [reconnecting]);
  if (!reconnecting || !long) return "none";
  return online ? "lost" : "offline";
}

export function ConnectionNotice({ sync, live }: { sync: SyncState | null; live?: boolean }) {
  const notice = useConnectionNotice(sync, live);
  if (notice === "none") return null;
  return (
    <div className="banner" role="status">
      {notice === "offline" ? "You're offline. Messages will catch up once you're back." : "Connection lost. Reconnecting…"}
    </div>
  );
}
