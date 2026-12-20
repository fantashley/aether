import { AutoDiscovery, ClientEvent, HttpApiEvent, SyncState, createClient, type MatrixClient } from "matrix-js-sdk";
import { disposeMedia } from "./media";

const STORAGE_KEY = "aether.session";
const DEVICE_NAME = "Aether (web)";

export interface Session {
  baseUrl: string;
  userId: string;
  accessToken: string;
  deviceId?: string;
}

export function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as Partial<Session>;
    if (typeof s.baseUrl !== "string" || typeof s.userId !== "string" || typeof s.accessToken !== "string") {
      clearSession();
      return null;
    }
    return {
      baseUrl: secureBaseUrl(s.baseUrl),
      userId: s.userId,
      accessToken: s.accessToken,
      deviceId: typeof s.deviceId === "string" ? s.deviceId : undefined,
    };
  } catch {
    // Unreadable, or saved with a base URL we no longer accept: start over.
    clearSession();
    return null;
  }
}

function saveSession(session: Session) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

export function clearSession() {
  localStorage.removeItem(STORAGE_KEY);
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Check a homeserver base URL before any credential goes near it: HTTPS only,
 * except for a homeserver on this machine (local development). Returns it
 * normalised, without a trailing slash.
 */
export function secureBaseUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`"${raw}" isn't a valid homeserver address.`);
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname) || url.hostname.endsWith(".localhost");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error(`Aether only connects to homeservers over HTTPS (got ${url.origin}).`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`"${raw}" isn't a valid homeserver address.`);
  }
  return url.toString().replace(/\/+$/, "");
}

/**
 * Turn whatever the person typed ("matrix.org", "https://hs.example.com",
 * or nothing, with a full @user:server ID) into a homeserver base URL.
 *
 * A domain with no .well-known at all is its own homeserver. If it has one
 * that can't be fetched or doesn't check out, we stop rather than guess: the
 * real homeserver may be elsewhere, and guessing would send credentials to
 * the wrong server. The person can then type the homeserver's full URL.
 */
export async function resolveHomeserver(input: string, userId?: string): Promise<string> {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return secureBaseUrl(trimmed);

  const domain = trimmed || userId?.split(":").slice(1).join(":") || "";
  if (!domain) throw new Error("Enter a homeserver, or a full user ID like @you:example.org.");

  const config = await AutoDiscovery.findClientConfig(domain);
  const hs = config["m.homeserver"];
  if (hs?.state === AutoDiscovery.SUCCESS && hs.base_url) return secureBaseUrl(hs.base_url);
  if (hs?.state === AutoDiscovery.PROMPT) return secureBaseUrl(`https://${domain}`);
  throw new Error(
    `Couldn't look up the homeserver for ${domain} (its .well-known/matrix/client is unreachable or invalid). ` +
      `Enter the homeserver's full address, like https://matrix.${domain}, to sign in anyway.`,
  );
}

export async function loginWithPassword(
  homeserver: string,
  username: string,
  password: string,
): Promise<Session> {
  const baseUrl = await resolveHomeserver(homeserver, username.startsWith("@") ? username : undefined);
  const temp = createClient({ baseUrl });

  let flows;
  try {
    flows = await temp.loginFlows();
  } catch {
    throw new Error(`Couldn't reach a Matrix homeserver at ${baseUrl}. Check the address.`);
  }
  if (!flows.flows.some((f) => f.type === "m.login.password")) {
    throw new Error(
      "This homeserver only allows browser sign-in (SSO/OIDC), which Aether doesn't support yet. Sign in with an access token instead.",
    );
  }

  const res = await temp.loginRequest({
    type: "m.login.password",
    identifier: { type: "m.id.user", user: username },
    password,
    initial_device_display_name: DEVICE_NAME,
  });

  const session: Session = {
    baseUrl: res.well_known?.["m.homeserver"]?.base_url ? secureBaseUrl(res.well_known["m.homeserver"].base_url) : baseUrl,
    userId: res.user_id,
    accessToken: res.access_token,
    deviceId: res.device_id,
  };
  saveSession(session);
  return session;
}

export async function loginWithAccessToken(homeserver: string, accessToken: string): Promise<Session> {
  const baseUrl = await resolveHomeserver(homeserver);
  const temp = createClient({ baseUrl, accessToken: accessToken.trim() });
  const who = await temp.whoami();
  const session: Session = {
    baseUrl,
    userId: who.user_id,
    accessToken: accessToken.trim(),
    deviceId: who.device_id,
  };
  saveSession(session);
  return session;
}

/**
 * Start syncing a saved session. `onLoggedOut` runs if the homeserver says
 * the token is no longer valid (revoked, expired, signed out elsewhere),
 * including on the very first sync.
 */
export async function startClient(session: Session, onLoggedOut: () => void): Promise<MatrixClient> {
  const client = createClient({
    baseUrl: secureBaseUrl(session.baseUrl),
    accessToken: session.accessToken,
    userId: session.userId,
    deviceId: session.deviceId,
    timelineSupport: true,
  });
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    onLoggedOut();
  };
  client.on(HttpApiEvent.SessionLoggedOut, end);
  client.on(ClientEvent.Sync, (state, _prev, data) => {
    const errcode = (data?.error as { errcode?: string } | undefined)?.errcode;
    if (state === SyncState.Error && errcode === "M_UNKNOWN_TOKEN") end();
  });
  try {
    await client.startClient({ initialSyncLimit: 30, lazyLoadMembers: true });
  } catch (err) {
    client.stopClient();
    throw err;
  }
  return client;
}

/** Forget a session locally: stop syncing, drop cached media and the saved token. */
export function endSessionLocally(client: MatrixClient | null) {
  client?.stopClient();
  if (client) disposeMedia(client);
  clearSession();
}

export async function signOut(client: MatrixClient) {
  try {
    await client.logout(true);
  } finally {
    endSessionLocally(client);
  }
}
