import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, type MatrixClient } from "matrix-js-sdk";
import { LOOK_MS, keyCounts, keysAtRisk } from "./keysAtRisk";

const ME = "@me:hs";

/** An account whose keys are all backed up, with a recovery key, except as `over` says. */
function account(over: {
  counts?: { total: number; backedUp: number } | null;
  check?: unknown;
  /** What the server says when asked for the backup itself. */
  backup?: () => Promise<unknown>;
  active?: string | null;
  /** What each secret in secret storage is locked with; null for none stored. */
  under?: string | null;
  defaultKey?: string | null;
  /** The key to the backup, on this device. */
  backupKey?: Uint8Array | null;
  /** How many keys the server says the backup has. */
  count?: number;
  others?: { id: string; verified: boolean; dehydrated?: boolean }[];
} = {}) {
  const others = over.others ?? [];
  const crypto = {
    olmMachine: over.counts === null ? {} : { roomKeyCounts: async () => over.counts ?? { total: 5, backedUp: 5 } },
    checkKeyBackupAndEnable: async () => (over.check === undefined ? { backupInfo: { version: "7", count: over.count ?? 5 }, trustInfo: {} } : over.check),
    getSessionBackupPrivateKey: async () => over.backupKey ?? null,
    getActiveSessionBackupVersion: async () => (over.active === undefined ? "7" : over.active),
    getUserDeviceInfo: async () => new Map([[ME, new Map(others.map((d) => [d.id, { dehydrated: !!d.dehydrated }]))]]),
    getDeviceVerificationStatus: async (_: string, id: string) => ({ crossSigningVerified: id === "OWN" || !!others.find((d) => d.id === id)?.verified }),
  };
  const under = over.under === undefined ? "k" : over.under;
  const account = (path: string) => {
    const type = decodeURIComponent(path.split("/").pop()!);
    if (type === "m.secret_storage.default_key") return over.defaultKey === null ? {} : { key: over.defaultKey ?? "k" };
    if (type.startsWith("m.secret_storage.key.")) return { algorithm: "m.secret_storage.v1.aes-hmac-sha2" };
    return under ? { encrypted: { [under]: { iv: "i", ciphertext: "c", mac: "m" } } } : {};
  };
  return {
    getCrypto: () => crypto,
    getUserId: () => ME,
    http: { authedRequest: async (_: string, path: string) => (path.includes("/account_data/") ? account(path) : over.backup ? over.backup() : { version: "7" }) },
    getSafeUserId: () => ME,
    getDeviceId: () => "OWN",
    getDevices: async () => ({ devices: [{ device_id: "OWN" }, ...others.map((d) => ({ device_id: d.id }))] }),
  } as unknown as MatrixClient;
}

const none = async () => Promise.reject({ data: { errcode: "M_NOT_FOUND" } });

afterEach(() => vi.useRealTimers());

describe("keysAtRisk", () => {
  const backedUp = { kind: "backed-up", version: "7" };

  it("says what might open a backup that holds every key", async () => {
    expect(await keysAtRisk(account())).toEqual({ ...backedUp, recovery: expect.any(String), device: false });
    expect(await keysAtRisk(account({ under: null, others: [{ id: "B", verified: true }] }))).toEqual({ ...backedUp, recovery: null, device: true });
  });

  it("finds nothing to lose only without keys, to messages or to a backup", async () => {
    const empty = { counts: { total: 0, backedUp: 0 } };
    expect(await keysAtRisk(account({ ...empty, check: null, backup: none }))).toEqual({ kind: "nothing" });
    expect(await keysAtRisk(account({ ...empty, backupKey: new Uint8Array(32), under: null }))).toEqual({ kind: "locked" });
  });

  it("finds a backup nothing else can open", async () => {
    expect(await keysAtRisk(account({ defaultKey: null }))).toEqual({ kind: "locked" });
    // Stored under an older recovery key; the other devices are unverified, or only storage on the server.
    const others = [{ id: "B", verified: false }, { id: "C", verified: true, dehydrated: true }];
    expect(await keysAtRisk(account({ under: "old", others }))).toEqual({ kind: "locked" });
  });

  it("notices a key that came while the server was being asked", async () => {
    const client = account();
    const machine = (client.getCrypto() as unknown as { olmMachine: { roomKeyCounts(): Promise<unknown> } }).olmMachine;
    vi.spyOn(machine, "roomKeyCounts").mockResolvedValueOnce({ total: 5, backedUp: 5 }).mockResolvedValue({ total: 6, backedUp: 5 });
    expect(await keysAtRisk(client)).toEqual({ kind: "unfinished", left: 1 });
  });

  it("doesn't trust this device's record of a backup that has lost keys since", async () => {
    expect(await keysAtRisk(account({ count: 4 }))).toEqual({ kind: "unknown" });
  });

  it("finds keys not backed up, or not yet", async () => {
    expect(await keysAtRisk(account({ check: null, backup: none, active: null }))).toEqual({ kind: "not-backed-up" });
    expect(await keysAtRisk(account({ active: null }))).toEqual({ kind: "not-backed-up" }); // There is one, but this device doesn't trust it.
    expect(await keysAtRisk(account({ counts: { total: 5, backedUp: 3 } }))).toEqual({ kind: "unfinished", left: 2 });
  });

  it("never takes what it couldn't read for good news", async () => {
    expect(await keysAtRisk(null)).toEqual({ kind: "unknown" });
    expect(await keysAtRisk({ getCrypto: () => undefined } as unknown as MatrixClient)).toEqual({ kind: "unknown" });
    const offline = async () => Promise.reject(new TypeError("fetch failed"));
    expect(await keysAtRisk(account({ check: null, backup: offline }))).toEqual({ kind: "unknown" });
    expect(await keysAtRisk(account({ check: null }))).toEqual({ kind: "unknown" }); // It answered only the second time.
    expect(await keysAtRisk(account({ counts: null }))).toEqual({ kind: "unknown" });
    vi.useFakeTimers();
    const slow = account({ counts: { total: 1, backedUp: 1 } });
    (slow.getCrypto() as unknown as { checkKeyBackupAndEnable: unknown }).checkKeyBackupAndEnable = () => new Promise(() => {});
    const found = keysAtRisk(slow);
    await vi.advanceTimersByTimeAsync(LOOK_MS);
    expect(await found).toEqual({ kind: "unknown" });
  });

  it("counts keys with the SDK's real crypto, which keeps the count to itself", async () => {
    const client = createClient({ baseUrl: "https://hs", userId: ME, accessToken: "t", deviceId: "D", fetchFn: (async () => new Response("{}", { status: 404 })) as typeof fetch });
    await client.initRustCrypto({ useIndexedDB: false });
    expect(await keyCounts(client)).toEqual({ total: 0, backedUp: 0 });
    client.stopClient();
  });
});
