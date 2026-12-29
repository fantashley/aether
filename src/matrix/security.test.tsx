import { describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { StrictMode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import type { MatrixClient } from "matrix-js-sdk";
import { CryptoEvent, VerificationPhase, VerificationRequestEvent, VerifierEvent } from "matrix-js-sdk/lib/crypto-api";

const unlock = vi.hoisted(() => ({ fn: vi.fn() }));
const restore = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("./verification", async (orig) => ({
  ...(await orig<typeof import("./verification")>()),
  unlockWithRecovery: (...a: unknown[]) => unlock.fn(...a),
  restoreBackup: (...a: unknown[]) => restore.fn(...a),
}));

const { Security } = await import("./security");

const tick = () => new Promise((r) => setTimeout(r, 0));

function fakeRequest(init: { initiatedByMe: boolean; phase?: VerificationPhase }) {
  const r = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const verifier = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const sas = { sas: { emoji: [["🐶", "Dog"]] }, confirm: vi.fn(async () => {}), mismatch: vi.fn(), cancel: vi.fn() };
  verifier.verify = vi.fn(() => new Promise(() => {}));
  verifier.getShowSasCallbacks = () => null;
  Object.assign(r, {
    phase: init.phase ?? VerificationPhase.Requested,
    initiatedByMe: init.initiatedByMe,
    isSelfVerification: true,
    accepting: false,
    verifier: undefined,
    cancellationCode: null,
  });
  const to = (phase: VerificationPhase) => {
    r.phase = phase;
    r.emit(VerificationRequestEvent.Change);
  };
  r.accept = vi.fn(async () => {});
  r.cancel = vi.fn(async () => to(VerificationPhase.Cancelled));
  r.startVerification = vi.fn(async () => {
    r.verifier = verifier;
    to(VerificationPhase.Started);
    verifier.emit(VerifierEvent.ShowSas, sas);
    return verifier;
  });
  return { r: r as never, raw: r, to, sas };
}

function fakeClient(requestOwn?: () => Promise<unknown>) {
  const c = new EventEmitter() as EventEmitter & Record<string, unknown>;
  c.getCrypto = () => ({ requestOwnUserVerification: requestOwn ?? (async () => fakeRequest({ initiatedByMe: true }).r) });
  return c as unknown as MatrixClient & EventEmitter;
}

describe("verifying with another device", () => {
  it("incoming: accept, then start comparing when ready, then confirm", async () => {
    const client = fakeClient();
    const s = new Security(client);
    const { r, raw, to, sas } = fakeRequest({ initiatedByMe: false });
    client.emit(CryptoEvent.VerificationRequestReceived, r);
    expect(s.get().dialog).toEqual({ step: "incoming", accepting: false });

    await s.accept();
    expect(raw.accept).toHaveBeenCalled();
    to(VerificationPhase.Ready);
    expect(s.get().dialog).toEqual({ step: "ready", starting: false });

    await s.startSas();
    expect(raw.startVerification).toHaveBeenCalledWith("m.sas.v1");
    expect(s.get().dialog).toMatchObject({ step: "emoji", answered: false });
    await s.confirmSas();
    expect(sas.confirm).toHaveBeenCalled();
    to(VerificationPhase.Done);
    expect(s.get().dialog).toEqual({ step: "done" });
  });

  it("shows a failed accept or start, and lets you try again", async () => {
    const client = fakeClient();
    const s = new Security(client);
    const { r, raw, to } = fakeRequest({ initiatedByMe: false });
    (raw.accept as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("offline"));
    client.emit(CryptoEvent.VerificationRequestReceived, r);
    await s.accept();
    expect(s.get()).toMatchObject({ dialog: { step: "incoming", accepting: false }, error: expect.stringMatching(/offline/) });
    to(VerificationPhase.Ready);
    (raw.startVerification as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("unknown device"));
    await s.startSas();
    expect(s.get()).toMatchObject({ dialog: { step: "ready", starting: false }, error: expect.stringMatching(/unknown device/) });
  });

  it("starts comparing by itself when it asked and the other side is ready", async () => {
    const req = fakeRequest({ initiatedByMe: true });
    const client = fakeClient(async () => req.r);
    const s = new Security(client);
    await s.verifyWithDevice();
    expect(s.get().dialog).toEqual({ step: "waiting", incoming: false });
    req.to(VerificationPhase.Ready);
    await tick();
    expect(req.raw.startVerification).toHaveBeenCalled();
    expect(s.get().dialog).toMatchObject({ step: "emoji" });
  });

  it("cancels a request that finishes sending after the dialog was closed", async () => {
    let send!: (r: unknown) => void;
    const req = fakeRequest({ initiatedByMe: true });
    const client = fakeClient(() => new Promise((r) => (send = r)));
    const s = new Security(client);
    s.open();
    const asking = s.verifyWithDevice();
    expect(s.get().dialog).toEqual({ step: "asking" });
    s.dismiss();
    send(req.r);
    await asking;
    expect(req.raw.cancel).toHaveBeenCalled();
    expect(s.get().dialog).toBeNull();
  });

  it("declines an incoming request while asking, then follows its own when sent", async () => {
    let send!: (r: unknown) => void;
    const mine = fakeRequest({ initiatedByMe: true });
    const client = fakeClient(() => new Promise((r) => (send = r)));
    const s = new Security(client);
    const asking = s.verifyWithDevice();
    const theirs = fakeRequest({ initiatedByMe: false });
    client.emit(CryptoEvent.VerificationRequestReceived, theirs.r);
    expect(theirs.raw.cancel).toHaveBeenCalled();
    send(mine.r);
    await asking;
    expect(s.get().dialog).toEqual({ step: "waiting", incoming: false });
    expect(mine.raw.cancel).not.toHaveBeenCalled();
  });

  it("shows a failed ask on the chooser", async () => {
    const client = fakeClient(async () => {
      throw new Error("no network");
    });
    const s = new Security(client);
    await s.verifyWithDevice();
    expect(s.get()).toMatchObject({ dialog: { step: "choose" }, error: expect.stringMatching(/no network/) });
  });

  it("declines a second incoming request while one is under way", async () => {
    const client = fakeClient();
    new Security(client);
    const first = fakeRequest({ initiatedByMe: false });
    const second = fakeRequest({ initiatedByMe: false });
    client.emit(CryptoEvent.VerificationRequestReceived, first.r);
    client.emit(CryptoEvent.VerificationRequestReceived, second.r);
    expect(second.raw.cancel).toHaveBeenCalled();
    expect(first.raw.cancel).not.toHaveBeenCalled();
  });

  it("isn't canceled by the UI remounting (StrictMode); only by dismissing", async () => {
    const { SecurityBanner } = await import("../components/Security");
    const client = fakeClient();
    Object.assign(client, {
      getDeviceId: () => "D",
      getSafeUserId: () => "@me:x",
      secretStorage: { getDefaultKeyId: async () => null },
    });
    const crypto = (client.getCrypto as unknown as () => Record<string, unknown>)();
    Object.assign(crypto, {
      userHasCrossSigningKeys: async () => true,
      getDeviceVerificationStatus: async () => ({ crossSigningVerified: false }),
    });
    client.getCrypto = (() => crypto) as never;
    const { securityFor } = await import("./security");
    const s = securityFor(client);
    const req = fakeRequest({ initiatedByMe: false });
    client.emit(CryptoEvent.VerificationRequestReceived, req.r);
    render(
      <StrictMode>
        <SecurityBanner client={client} />
      </StrictMode>,
    );
    await act(tick);
    expect(req.raw.cancel).not.toHaveBeenCalled();
    // It opened by itself: the keyboard is its own, though no button of it is pressed by a key on its way.
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Verify this device");
    act(() => s.dismiss());
    expect(req.raw.cancel).toHaveBeenCalled();
    cleanup();
  });
});

it("waits to know that setup is finished before it offers notifications", async () => {
  vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission: "default" }));
  localStorage.removeItem("aether.notifications");
  const setup = await import("./setup");
  let answer!: (s: "none") => void;
  let verified = true;
  const status = vi.spyOn(setup, "setupStatus").mockImplementation(() => new Promise((r) => (answer = r)));
  const { SecurityBanner } = await import("../components/Security");
  const client = fakeClient();
  Object.assign(client, { getDeviceId: () => "D", getSafeUserId: () => "@me:x", secretStorage: { getDefaultKeyId: async () => null } });
  const crypto = (client.getCrypto as unknown as () => Record<string, unknown>)();
  Object.assign(crypto, { userHasCrossSigningKeys: async () => true, getDeviceVerificationStatus: async () => ({ crossSigningVerified: verified }) });
  client.getCrypto = (() => crypto) as never;
  const { queryAllByRole } = render(<SecurityBanner client={client} />);
  await act(tick);
  expect(status).toHaveBeenCalled();
  expect(queryAllByRole("button", { name: "Turn on" })).toHaveLength(0);
  await act(async () => answer("none"));
  expect(queryAllByRole("button", { name: "Turn on" })).toHaveLength(1);
  // Unverified for a while, then verified again: it's asked again, and waited for.
  for (const [now, offers] of [[false, 0], [true, 0]] as const) {
    verified = now;
    await act(async () => void client.emit(CryptoEvent.KeysChanged, {} as never));
    await act(tick);
    expect(queryAllByRole("button", { name: "Turn on" })).toHaveLength(offers);
  }
  expect(status).toHaveBeenCalledTimes(2);
  await act(async () => answer("none"));
  expect(queryAllByRole("button", { name: "Turn on" })).toHaveLength(1);
  status.mockRestore();
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["verified", true, 1],
  ["not verified yet", false, 0],
])("offers notifications only once encryption has nothing to say: %s", async (_, crossSigningVerified, offers) => {
  vi.stubGlobal("Notification", Object.assign(vi.fn(), { permission: "default" }));
  localStorage.removeItem("aether.notifications");
  const { SecurityBanner } = await import("../components/Security");
  const client = fakeClient();
  Object.assign(client, { getDeviceId: () => "D", getSafeUserId: () => "@me:x", secretStorage: { getDefaultKeyId: async () => null } });
  const crypto = (client.getCrypto as unknown as () => Record<string, unknown>)();
  Object.assign(crypto, { userHasCrossSigningKeys: async () => true, getDeviceVerificationStatus: async () => ({ crossSigningVerified }) });
  client.getCrypto = (() => crypto) as never;
  const { queryAllByRole } = render(<SecurityBanner client={client} />);
  expect(queryAllByRole("button", { name: "Turn on" })).toHaveLength(0);
  await act(tick);
  expect(queryAllByRole("button", { name: "Turn on" })).toHaveLength(offers);
  cleanup();
  vi.unstubAllGlobals();
});

describe("recovering with the recovery key", () => {
  it("runs one at a time, and can't be dismissed while it runs", async () => {
    let finish!: (v: unknown) => void;
    unlock.fn.mockImplementation(() => new Promise((r) => (finish = r)));
    const s = new Security(fakeClient());
    s.chooseRecovery();
    const first = s.recover("key");
    void s.recover("key");
    expect(unlock.fn).toHaveBeenCalledTimes(1);
    s.dismiss();
    expect(s.get().dialog).toEqual({ step: "recovery", busy: true });
    finish({});
    await first;
    expect(s.get().dialog).toEqual({ step: "recovered", backupError: undefined });
  });
});

describe("restoring the backup", () => {
  it("settles after one restore when its own key write announces the key", async () => {
    const real = await vi.importActual<typeof import("./verification")>("./verification");
    const client = fakeClient();
    const restoreKeyBackup = vi.fn(async () => ({ total: 0, imported: 0 }));
    client.getCrypto = (() => ({
      checkKeyBackupAndEnable: async () => ({ backupInfo: { version: "7" }, trustInfo: { matchesDecryptionKey: true } }),
      getSessionBackupPrivateKey: async () => new Uint8Array(32),
      // Like the SDK: re-filing the key announces it, before resolving.
      storeSessionBackupPrivateKey: async () => void client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, "7"),
      restoreKeyBackup,
    })) as never;
    restore.fn.mockImplementation(real.restoreBackup);
    const s = new Security(client);
    s.setVerified(true);
    for (let i = 0; i < 5; i++) await tick();
    expect(restoreKeyBackup).toHaveBeenCalledTimes(1);
    expect(s.get().restore).toBeNull();

    // A key for another version, arriving during restore's own write, still queues a run.
    let external = 1;
    client.getCrypto = ((orig) => () => ({
      ...orig(),
      storeSessionBackupPrivateKey: async () => {
        if (external-- > 0) client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, "8");
        client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, "7");
      },
    }))(client.getCrypto as () => object) as never;
    client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, "8");
    for (let i = 0; i < 10; i++) await tick();
    expect(restoreKeyBackup).toHaveBeenCalledTimes(3);
    expect(s.get().restore).toBeNull();

    // A key arriving from elsewhere still runs it again.
    client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, "7");
    for (let i = 0; i < 5; i++) await tick();
    expect(restoreKeyBackup).toHaveBeenCalledTimes(4);
  });

  it("runs again when a key arrives during a restore", async () => {
    const runs: Array<() => void> = [];
    restore.fn.mockImplementation(() => new Promise<void>((r) => runs.push(r)));
    const client = fakeClient();
    const s = new Security(client);
    s.setVerified(true);
    await tick();
    expect(runs).toHaveLength(1);
    client.emit(CryptoEvent.KeyBackupDecryptionKeyCached, "7");
    runs[0]();
    await tick();
    expect(runs).toHaveLength(2);
    runs[1]();
    await tick();
    expect(s.get().restore).toBeNull();
  });
});
