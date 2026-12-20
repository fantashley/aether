const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname) || hostname.endsWith(".localhost");
}

/**
 * Parse a URL that credentials will be sent to: HTTPS only, except on this
 * machine (local development), with no user info or fragment. A query is
 * allowed only where `allowQuery` says so (OAuth endpoints may carry one).
 */
export function secureUrl(raw: string, what: string, { allowQuery = false } = {}): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`The ${what} address "${raw}" isn't valid.`);
  }
  const loopback = isLoopbackHost(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`Aether only connects to a ${what} over HTTPS (got ${url.origin}).`);
  }
  if (url.username || url.password || url.hash || (url.search && !allowQuery)) {
    throw new Error(`The ${what} address "${raw}" isn't valid.`);
  }
  return url;
}

/**
 * Check a homeserver base URL before any credential goes near it, and return
 * it normalised, without a trailing slash.
 */
export function secureBaseUrl(raw: string): string {
  return secureUrl(raw, "homeserver").toString().replace(/\/+$/, "");
}
