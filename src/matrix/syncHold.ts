import type { MatrixClient } from "matrix-js-sdk";
import { useSyncExternalStore } from "react";

// Asking for the next sync tells the server that everything in the last one
// arrived, and it deletes the message keys in it. The SDK asks even if it
// couldn't save them, or has no encryption to save them with, and those
// messages could then never be read here. So once keys can't be saved, a
// client's syncs are held for good; only a client started in its place, from
// the position saved before that, may ask again (#324).

const held = new WeakMap<MatrixClient, string>();
const listeners = new Set<() => void>();

/** Ask for no more syncs with this client. `reason`: what to tell the person. */
export function holdSyncs(client: MatrixClient, reason: string) {
  if (held.has(client)) return;
  held.set(client, reason);
  for (const fn of [...listeners]) fn();
}

/** Why this client's syncs are held, or null if they aren't. */
export const syncsHeld = (client: MatrixClient): string | null => held.get(client) ?? null;

export function onSyncsHeld(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** `syncsHeld`, kept up to date. */
export const useSyncsHeld = (client: MatrixClient) => useSyncExternalStore(onSyncsHeld, () => syncsHeld(client));

/** How often in a row each session's keys couldn't be saved. Outlives its clients, as each failure ends one. */
const failures = new Map<string, number>();
const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 5 * 60_000;

/** How long to wait before starting again: longer each time in a row. */
export function nextRetryMs(sessionId: string): number {
  const n = failures.get(sessionId) ?? 0;
  failures.set(sessionId, n + 1);
  return Math.min(FIRST_RETRY_MS * 2 ** n, LAST_RETRY_MS);
}
/** The session's keys were saved. */
export const keysSaved = (sessionId: string) => void failures.delete(sessionId);
