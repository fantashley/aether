// What the homeserver supports (GET /_matrix/client/versions). The SDK asks
// before it shows anything, so on a phone just waking up, the app would wait
// on the network with its rooms already here (#223). The last answer is kept
// and used at once, and a newer one is fetched for next time. Forgotten with
// the session (storage.ts).

import { VERSIONS_KEY as KEY, readSession, withSessionLock } from "./storage";

interface Saved {
  baseUrl: string;
  sessionId: string;
  body: string;
}

function read(baseUrl: string, sessionId: string): string | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Saved> | null;
    if (s?.baseUrl !== baseUrl || s.sessionId !== sessionId || typeof s.body !== "string") return null;
    return valid(s.body) ? s.body : null;
  } catch {
    return null;
  }
}

function valid(body: string): boolean {
  try {
    return Array.isArray((JSON.parse(body) as { versions?: unknown } | null)?.versions);
  } catch {
    return false;
  }
}

/**
 * `send`, answering the first request for the server's versions with the
 * last answer kept for this session, if any. `onNewer`: the server has since
 * said something else. `patience`: how long to wait for a first answer.
 */
export function rememberVersions(
  send: typeof fetch,
  baseUrl: string,
  sessionId: string,
  { onNewer, patience }: { onNewer?(): void; patience?: number } = {},
): typeof fetch {
  const path = `${baseUrl.replace(/\/+$/, "")}/_matrix/client/versions`;
  let late = false;
  // Only while this is still the saved session: its answer may come after a sign-out.
  const keep = async (res: Response, was: string | null) => {
    const body = await res.text();
    if (!valid(body)) return;
    await withSessionLock(() => {
      if (readSession()?.id === sessionId) localStorage.setItem(KEY, JSON.stringify({ baseUrl, sessionId, body } satisfies Saved));
    });
    // Late, the asker has gone on without any.
    if (was === null ? late : body !== was) onNewer?.();
  };
  const ask = async (input: RequestInfo | URL, init: RequestInit | undefined, was: string | null): Promise<Response> => {
    const res = await send(input, init);
    if (res.ok) void keep(res.clone(), was).catch(() => {}); // Not kept: asked for again next time.
    return res;
  };
  let first = true;
  return (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    // Asked without the token (as the SDK checks the connection), the answer may differ: not that one.
    if (url.split("?")[0] !== path || !new Headers(init?.headers).has("Authorization")) return send(input, init);
    const kept = first ? read(baseUrl, sessionId) : null;
    const wait = first ? patience : undefined;
    first = false;
    if (kept === null) {
      const asked = ask(input, init, null);
      return wait === undefined ? asked : inTime(asked, wait, () => (late = true));
    }
    // Not with the caller's signal: its request is over once it's answered here.
    void ask(input, { ...init, signal: undefined }, kept).catch(() => {});
    return Promise.resolve(new Response(kept, { status: 200, headers: { "Content-Type": "application/json" } }));
  };
}

/** `asked`, or an error if it isn't settled within `ms`, telling `onLate`. */
function inTime<T>(asked: Promise<T>, ms: number, onLate: () => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      onLate();
      reject(new TypeError("The server didn't say what it supports in time."));
    }, ms);
    asked.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
