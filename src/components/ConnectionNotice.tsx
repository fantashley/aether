import { useEffect, useState, useSyncExternalStore } from "react";
import { SyncState } from "matrix-js-sdk";

/** How long a reconnect goes unremarked: opening the app after a while reconnects as a matter of course. */
export const QUIET_AFTER_MS = 2_000;
/** How long before a reconnect is worth a warning. */
export const LOST_AFTER_MS = 15_000;

type Notice = "none" | "quiet" | "lost" | "offline";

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
 * What to say while sync reconnects. Nothing at first; then a quiet
 * "Connecting…"; a warning only once it's gone on a while. Being offline
 * comes first: it's said at once, for as long as it lasts.
 */
export function useConnectionNotice(sync: SyncState | null): Notice {
  const reconnecting = sync === SyncState.Reconnecting;
  const online = useOnline();
  // How long this reconnect has gone on.
  const [elapsed, setElapsed] = useState<"none" | "quiet" | "lost">("none");
  useEffect(() => {
    setElapsed("none");
    if (!reconnecting) return;
    const quiet = window.setTimeout(() => setElapsed("quiet"), QUIET_AFTER_MS);
    const lost = window.setTimeout(() => setElapsed("lost"), LOST_AFTER_MS);
    return () => {
      window.clearTimeout(quiet);
      window.clearTimeout(lost);
    };
  }, [reconnecting]);
  if (!reconnecting) return "none";
  return online ? elapsed : "offline";
}

export function ConnectionNotice({ sync }: { sync: SyncState | null }) {
  const notice = useConnectionNotice(sync);
  if (notice === "none") return null;
  return (
    <div className={`banner ${notice === "quiet" ? "banner-quiet" : ""}`} role="status">
      {notice === "quiet"
        ? "Connecting…"
        : notice === "offline"
          ? "You're offline. Messages will catch up once you're back."
          : "Connection lost. Reconnecting…"}
    </div>
  );
}
