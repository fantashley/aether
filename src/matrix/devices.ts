// The devices signed in to your account: listing, renaming and signing them out.
import { createClient, type MatrixClient } from "matrix-js-sdk";
import type { AuthDict, IAuthData } from "matrix-js-sdk/lib/interactive-auth";
import { formatDay, formatTime } from "./events";
import { httpsAccountUrl } from "./oauth";

/** What Aether can say of a device's encryption. */
export type DeviceStanding = "verified" | "unverified" | "no-keys";

export interface SignedInDevice {
  id: string;
  name: string | null;
  lastSeen: number | null;
  ip: string | null;
  /** The one this is. */
  current: boolean;
}

/** Your devices: this one first, then the most recently used. */
export async function readDevices(client: MatrixClient): Promise<SignedInDevice[]> {
  const own = client.getDeviceId();
  const { devices } = await client.getDevices();
  return devices
    .map((d) => ({
      id: d.device_id,
      name: d.display_name?.trim() || null,
      lastSeen: d.last_seen_ts || null,
      ip: d.last_seen_ip || null,
      current: d.device_id === own,
    }))
    .sort((a, b) => Number(b.current) - Number(a.current) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
}

/**
 * Each device's standing, as far as it's known. Apart from the list, as it
 * can take a while, and never fails: the list does without it. Only this
 * device's own while it isn't verified, as it can't vouch for the others.
 */
export async function readStandings(client: MatrixClient, ids: string[]): Promise<Map<string, DeviceStanding>> {
  const me = client.getSafeUserId();
  const own = client.getDeviceId();
  const found = new Map<string, DeviceStanding>();
  const crypto = client.getCrypto();
  if (!crypto || !own) return found;
  try {
    // Waits for a device list being fetched, so a new device isn't taken for one without keys.
    await crypto.getUserDeviceInfo([me]);
    const verified = !!(await crypto.getDeviceVerificationStatus(me, own))?.crossSigningVerified;
    found.set(own, verified ? "verified" : "unverified");
    if (!verified) return found;
    for (const id of ids) {
      if (id === own) continue;
      const status = await crypto.getDeviceVerificationStatus(me, id);
      found.set(id, !status ? "no-keys" : status.crossSigningVerified ? "verified" : "unverified");
    }
  } catch {
    // What was found so far.
  }
  return found;
}

/** When and where a device was last used, as its server tells it. */
export function lastUsed(d: Pick<SignedInDevice, "lastSeen" | "ip">): string {
  const parts = [];
  if (d.lastSeen) parts.push(`Last used ${formatDay(d.lastSeen).replace(/^(Today|Yesterday)$/, (w) => w.toLowerCase())} at ${formatTime(d.lastSeen)}`);
  if (d.ip) parts.push(d.ip);
  return parts.join(" · ");
}

export async function renameDevice(client: MatrixClient, id: string, name: string): Promise<void> {
  await client.setDeviceDetails(id, { display_name: name.trim() });
}

// ---------------------------------------------------------------------------
// Signing out

/** Where devices are signed out: in Aether, or on the account's own site (OAuth servers refuse it from an app). */
export type SignOutPlace = { at: "here" } | { at: "site"; url: string | null; actions: string[] };

/** `oauth`: given if this session signed in that way, with the account page found then, if any. */
export async function signOutPlace(client: MatrixClient, oauth?: { accountUrl?: string }): Promise<SignOutPlace> {
  const saved: SignOutPlace = { at: "site", url: httpsAccountUrl(oauth?.accountUrl) ?? null, actions: [] };
  try {
    // From the server itself: an OAuth session's own client answers this
    // with what it signed in with (OAuthTokens), which has no account page.
    const m = await createClient({ baseUrl: client.getHomeserverUrl() }).getAuthMetadata();
    const url = httpsAccountUrl(m.account_management_uri);
    return url ? { at: "site", url, actions: m.account_management_actions_supported ?? [] } : saved;
  } catch {
    // For a session that isn't OAuth: no such API, so a server that takes
    // passwords. If it only couldn't be asked, trying here is harmless: a
    // server that doesn't allow it refuses.
    return oauth ? saved : { at: "here" };
  }
}

// The actions' names in the spec, then those from before it.
const DELETE = ["org.matrix.device_delete", "org.matrix.session_end"];
const LIST = ["org.matrix.devices_list", "org.matrix.sessions_list"];

function accountAction(place: { url: string }, action: string, id?: string): string {
  const url = new URL(place.url);
  url.searchParams.set("action", action);
  if (id !== undefined) url.searchParams.set("device_id", id);
  return url.toString();
}

/** The account site's page for signing out this device, if it says it has one. */
export function deletePage(place: { url: string; actions: string[] }, id: string): string | null {
  const action = DELETE.find((a) => place.actions.includes(a));
  return action ? accountAction(place, action, id) : null;
}

/** The account site's list of devices, or its front page. */
export function devicesPage(place: { url: string; actions: string[] }): string {
  const action = LIST.find((a) => place.actions.includes(a));
  return action ? accountAction(place, action) : place.url;
}

/** The server wants your password first. `session` goes back with it. */
export class PasswordNeeded extends Error {
  constructor(
    readonly session: string | undefined,
    /** A password was given, and it was wrong. */
    readonly wrong: boolean,
  ) {
    super(wrong ? "That password isn't right." : "Your password is needed.");
  }
}

export class DeviceError extends Error {}

/**
 * Sign out exactly these devices, never this one. Throws PasswordNeeded if
 * the server asks for the password (or for another try at it).
 */
export async function signOutDevices(client: MatrixClient, ids: string[], auth?: { password: string; session?: string }): Promise<void> {
  if (!ids.length) return;
  const own = client.getDeviceId();
  if (!own || ids.includes(own)) throw new DeviceError("Sign this device out with the sidebar's Sign out button.");
  const dict = auth && {
    type: "m.login.password",
    identifier: { type: "m.id.user", user: client.getSafeUserId() },
    password: auth.password,
    ...(auth.session !== undefined && { session: auth.session }),
  };
  try {
    await client.deleteMultipleDevices(ids, dict as AuthDict | undefined);
  } catch (err) {
    const { httpStatus, data } = err as { httpStatus?: number; data?: IAuthData & { errcode?: string } };
    if (httpStatus !== 401 || !data?.flows) throw err;
    const done = data.completed ?? [];
    // A way through that needs only the password, or only the password still.
    const password = data.flows.some((f) => {
      const left = f.stages.filter((s) => !done.includes(s));
      return left.length === 1 && left[0] === "m.login.password";
    });
    if (!password) throw new DeviceError("Your homeserver asks for a confirmation Aether can't give. Sign the device out from another app.");
    throw new PasswordNeeded(data.session, !!auth);
  }
}
