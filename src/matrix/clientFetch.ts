import type { MatrixClient } from "matrix-js-sdk";

/**
 * The fetch each client's authenticated requests go through. For an OAuth
 * session this refreshes expiring tokens; code outside the SDK that sends the
 * access token itself (media downloads) must use it too.
 */
const fetches = new WeakMap<MatrixClient, typeof fetch>();

export function setClientFetch(client: MatrixClient, fn: typeof fetch) {
  fetches.set(client, fn);
}

export function clientFetch(client: MatrixClient): typeof fetch {
  return fetches.get(client) ?? ((input, init) => fetch(input, init));
}
