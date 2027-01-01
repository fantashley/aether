import { invoke, isTauri } from "@tauri-apps/api/core";

// The app's own copy of a session's latest OAuth tokens (#331). A web view
// writes local storage to disk a little later, and a phone can close the app
// before then. Once new tokens have been used, the ones they replaced are
// refused, and the session and its keys would go with them. So in the app, new
// tokens are in a file before they're first used. The rest of the session
// stays in local storage, which says whose tokens these are (storage.ts).

export interface KeptTokens {
  sessionId: string;
  /** When they came, in ms since the epoch: later is newer. */
  refreshedAt: number;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}

/** What was asked last: one at a time, as Tauri may carry out two at once in either order. */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const run = last.then(() => invoke<T>(`plugin:aether|${command}`, args));
  last = run.catch(() => {});
  return run;
}

/** Resolves once they're on disk. */
export async function keepTokens(tokens: KeptTokens): Promise<void> {
  if (!isTauri()) return;
  // Without it, it's as in a browser: local storage has them, if a little later.
  await inTurn("keep_tokens", { tokens: JSON.stringify(tokens) }).catch((err) => console.warn("Couldn't keep the new tokens in a file:", err));
}

/** Those kept last, if any can be read. */
export async function keptTokens(): Promise<KeptTokens | null> {
  if (!isTauri()) return null;
  try {
    const t = JSON.parse((await inTurn<string | null>("kept_tokens")) ?? "null") as Partial<Record<keyof KeptTokens, unknown>> | null;
    if (typeof t?.sessionId !== "string" || typeof t.refreshedAt !== "number" || typeof t.accessToken !== "string" || !t.accessToken) return null;
    return {
      sessionId: t.sessionId,
      refreshedAt: t.refreshedAt,
      accessToken: t.accessToken,
      refreshToken: typeof t.refreshToken === "string" ? t.refreshToken : undefined,
      expiresAt: typeof t.expiresAt === "number" ? t.expiresAt : undefined,
    };
  } catch (err) {
    console.warn("Couldn't read the kept tokens:", err);
    return null;
  }
}

/** Delete a session's, as it's over. Another's stay: this may be carried out after the page was loaded again. */
export function forgetTokens(sessionId: string) {
  if (isTauri()) inTurn("forget_tokens", { sessionId }).catch((err) => console.warn("Couldn't delete the kept tokens:", err));
}

/** Resolves once all that was asked is done: nothing is left of a session that's over. */
export async function tokensSettled(): Promise<void> {
  await last;
}
