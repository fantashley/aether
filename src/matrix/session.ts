import { AutoDiscovery, createClient, type MatrixClient } from "matrix-js-sdk";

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
    return raw ? (JSON.parse(raw) as Session) : null;
  } catch {
    return null;
  }
}

function saveSession(session: Session) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
}

export function clearSession() {
  localStorage.removeItem(STORAGE_KEY);
}

/**
 * Turn whatever the person typed ("matrix.org", "https://hs.example.com",
 * or nothing, with a full @user:server ID) into a homeserver base URL.
 */
export async function resolveHomeserver(input: string, userId?: string): Promise<string> {
  const trimmed = input.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) return trimmed;

  const domain = trimmed || userId?.split(":").slice(1).join(":") || "";
  if (!domain) throw new Error("Enter a homeserver, or a full user ID like @you:example.org.");

  const config = await AutoDiscovery.findClientConfig(domain);
  const hs = config["m.homeserver"];
  if (hs?.state === AutoDiscovery.SUCCESS && hs.base_url) return hs.base_url;
  return `https://${domain}`;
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
    baseUrl: res.well_known?.["m.homeserver"]?.base_url?.replace(/\/+$/, "") || baseUrl,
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

export async function startClient(session: Session): Promise<MatrixClient> {
  const client = createClient({
    baseUrl: session.baseUrl,
    accessToken: session.accessToken,
    userId: session.userId,
    deviceId: session.deviceId,
    timelineSupport: true,
  });
  await client.startClient({ initialSyncLimit: 30, lazyLoadMembers: true });
  return client;
}

export async function signOut(client: MatrixClient) {
  try {
    await client.logout(true);
  } finally {
    client.stopClient();
    clearSession();
  }
}
