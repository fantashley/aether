import type { MatrixClient } from "matrix-js-sdk";
import {
  CryptoEvent,
  VerificationPhase,
  VerificationRequestEvent,
  VerifierEvent,
  type ShowSasCallbacks,
  type VerificationRequest,
} from "matrix-js-sdk/lib/crypto-api";
import { RecoveryError, restoreBackup, unlockWithRecovery, type RestoreProgress } from "./verification";

// The verification dialog and the backup restore, as one object per client.
// It lives as long as the client, not as long as a React component, so
// remounting (StrictMode, navigation) never cancels or loses anything; only
// an explicit dismissal does. One verification at a time: a request from
// another device while one is under way is declined.

export type Dialog =
  | { step: "choose" }
  | { step: "asking" } // Sending a request to the other devices.
  | { step: "waiting"; incoming: boolean } // For the other device: to accept, or to start.
  | { step: "incoming"; accepting: boolean }
  | { step: "ready"; starting: boolean } // Both ready; this side may start comparing.
  | { step: "emoji"; emoji: [string, string][] | null; answered: boolean }
  | { step: "done" }
  | { step: "cancelled"; reason: string }
  | { step: "recovery"; busy: boolean }
  | { step: "recovered"; backupError?: string };

export type Restore = { state: "running"; progress: RestoreProgress } | { state: "failed"; error: string } | null;

export interface SecurityState {
  dialog: Dialog | null;
  /** A failure to show in the dialog, cleared by the next action. */
  error: string | null;
  restore: Restore;
}

export class Security {
  private state: SecurityState = { dialog: null, error: null, restore: null };
  private listeners = new Set<() => void>();
  private request: VerificationRequest | null = null;
  private sas: ShowSasCallbacks | null = null;
  private unfollow: (() => void) | null = null;
  /** Bumped on dismissal: an operation started earlier finds it changed and backs off. */
  private generation = 0;
  private recovering = false;
  private restoring = false;
  private restoreAgain = false;
  private verified = false;

  constructor(private readonly client: MatrixClient) {
    client.on(CryptoEvent.VerificationRequestReceived, this.onIncoming);
    client.on(CryptoEvent.KeyBackupDecryptionKeyCached, this.onBackupKey);
  }

  // -- state ---------------------------------------------------------------

  get(): SecurityState {
    return this.state;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<SecurityState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private show(dialog: Dialog | null, error: string | null = null) {
    this.set({ dialog, error });
  }

  /** Whether closing now would abandon something under way that can't be cancelled (recovery). */
  get busy(): boolean {
    return this.recovering;
  }

  // -- opening and closing -------------------------------------------------

  open() {
    if (this.state.dialog) return;
    this.show({ step: "choose" });
  }

  /** Close the dialog, cancelling a verification still under way. Not while recovering. */
  dismiss() {
    if (this.recovering) return;
    this.generation++;
    this.dropRequest(true);
    this.show(null);
  }

  private dropRequest(cancel: boolean) {
    const r = this.request;
    this.unfollow?.();
    this.unfollow = null;
    this.request = null;
    this.sas = null;
    if (cancel && r && r.phase !== VerificationPhase.Done && r.phase !== VerificationPhase.Cancelled) {
      void r.cancel().catch(() => {});
    }
  }

  // -- verifying with another device ---------------------------------------

  private onIncoming = (request: VerificationRequest) => {
    if (!request.isSelfVerification || request.initiatedByMe) return;
    // Busy with another verification, or recovering: decline this one.
    const d = this.state.dialog;
    const busy =
      this.recovering ||
      d?.step === "asking" ||
      (this.request && d && d.step !== "done" && d.step !== "cancelled");
    if (busy) {
      void request.cancel({ reason: "Already verifying", code: "m.user" }).catch(() => {});
      return;
    }
    this.generation++; // Anything this side started earlier is superseded.
    this.dropRequest(true);
    this.follow(request);
  };

  async verifyWithDevice() {
    const crypto = this.client.getCrypto();
    if (!crypto) return;
    const gen = ++this.generation;
    this.dropRequest(true);
    this.show({ step: "asking" });
    try {
      const request = await crypto.requestOwnUserVerification();
      // Dismissed (or restarted) while it was being sent: cancel it, don't follow it.
      if (gen !== this.generation) return void request.cancel().catch(() => {});
      this.follow(request);
    } catch (err) {
      if (gen === this.generation) this.show({ step: "choose" }, `Couldn't ask your other devices: ${message(err)}`);
    }
  }

  async accept() {
    const r = this.request;
    if (!r) return;
    this.show({ step: "incoming", accepting: true });
    try {
      await r.accept();
    } catch (err) {
      if (r === this.request) this.show({ step: "incoming", accepting: false }, `Couldn't accept: ${message(err)}`);
    }
  }

  async startSas() {
    const r = this.request;
    if (!r) return;
    this.show({ step: "ready", starting: true });
    try {
      await r.startVerification("m.sas.v1");
      if (r === this.request) this.update(); // The phase may not have moved yet.
    } catch (err) {
      if (r === this.request) this.show({ step: "ready", starting: false }, `Couldn't start comparing: ${message(err)}`);
    }
  }

  async confirmSas() {
    const sas = this.sas;
    const d = this.state.dialog;
    if (!sas || d?.step !== "emoji") return;
    this.show({ ...d, answered: true });
    try {
      await sas.confirm();
    } catch (err) {
      if (sas === this.sas) this.show({ ...d, answered: false }, `Couldn't confirm: ${message(err)}`);
    }
  }

  mismatchSas() {
    const sas = this.sas;
    const d = this.state.dialog;
    if (!sas || d?.step !== "emoji") return;
    this.show({ ...d, answered: true });
    sas.mismatch();
  }

  private follow(request: VerificationRequest) {
    this.request = request;
    request.on(VerificationRequestEvent.Change, this.update);
    this.unfollow = () => request.off(VerificationRequestEvent.Change, this.update);
    this.update();
  }

  private watchVerifier(request: VerificationRequest) {
    const verifier = request.verifier;
    if (!verifier || this.sas || request !== this.request) return;
    const showSas = (sas: ShowSasCallbacks) => {
      if (request !== this.request) return;
      this.sas = sas;
      this.show({ step: "emoji", emoji: sas.sas.emoji ?? null, answered: false });
    };
    verifier.on(VerifierEvent.ShowSas, showSas);
    const existing = verifier.getShowSasCallbacks();
    if (existing) showSas(existing);
    verifier.verify().catch((err) => {
      // A cancellation shows through the request's phase; anything else here.
      if (request === this.request && request.phase !== VerificationPhase.Cancelled) {
        this.show({ step: "cancelled", reason: `Verification failed: ${message(err)}` });
      }
    });
  }

  private update = () => {
    const request = this.request;
    if (!request) return;
    const d = this.state.dialog;
    switch (request.phase) {
      case VerificationPhase.Unsent:
      case VerificationPhase.Requested:
        if (request.initiatedByMe) this.show({ step: "waiting", incoming: false });
        else if (d?.step !== "incoming") this.show({ step: "incoming", accepting: request.accepting });
        break;
      case VerificationPhase.Ready:
        if (request.initiatedByMe) {
          // This side asked, so it starts comparing.
          if (d?.step !== "ready") void this.startSas();
        } else if (d?.step !== "ready") {
          // The other side asked: it usually starts; this side may too.
          this.show({ step: "ready", starting: false });
        }
        break;
      case VerificationPhase.Started:
        if (!this.sas) this.show({ step: "waiting", incoming: !request.initiatedByMe });
        this.watchVerifier(request);
        break;
      case VerificationPhase.Done:
        this.dropRequest(false);
        this.show({ step: "done" });
        this.recheck();
        break;
      case VerificationPhase.Cancelled:
        this.show({ step: "cancelled", reason: cancelReason(request) });
        this.dropRequest(false);
        break;
    }
  };

  // -- recovery key --------------------------------------------------------

  chooseRecovery() {
    this.generation++;
    this.dropRequest(true);
    this.show({ step: "recovery", busy: false });
  }

  async recover(input: string) {
    if (this.recovering) return;
    this.recovering = true;
    this.show({ step: "recovery", busy: true });
    try {
      const { backupError } = await unlockWithRecovery(this.client, input);
      this.show({ step: "recovered", backupError });
      this.recheck();
    } catch (err) {
      this.show(
        { step: "recovery", busy: false },
        err instanceof RecoveryError ? err.message : `Couldn't verify: ${message(err)}`,
      );
    } finally {
      this.recovering = false;
    }
  }

  // -- restoring the key backup --------------------------------------------

  private checks = new Set<() => void>();
  /** Called when this device's trust may have changed (useDeviceTrust re-checks). */
  onRecheck(fn: () => void): () => void {
    this.checks.add(fn);
    return () => this.checks.delete(fn);
  }
  private recheck() {
    for (const fn of this.checks) fn();
  }
  /** Something outside the controller (setup) may have changed this device's trust. */
  recheckTrust() {
    this.recheck();
  }

  /** Tell whether this device is verified: restoring starts when it becomes so. */
  setVerified(verified: boolean) {
    if (verified === this.verified) return;
    this.verified = verified;
    if (verified) void this.restore();
  }

  /** Per backup version, how many of restore's own writes of its key are in flight. */
  private readonly ownWrites = new Map<string, number>();
  private readonly ownWrite = {
    during: async <T>(version: string, fn: () => Promise<T>): Promise<T> => {
      this.ownWrites.set(version, (this.ownWrites.get(version) ?? 0) + 1);
      try {
        return await fn();
      } finally {
        const n = (this.ownWrites.get(version) ?? 1) - 1;
        if (n > 0) this.ownWrites.set(version, n);
        else this.ownWrites.delete(version);
      }
    },
  };

  /** A key announced for a version restore isn't itself writing is new: restore again. */
  private onBackupKey = (version?: unknown) => {
    if (!this.verified) return;
    if (typeof version === "string" && this.ownWrites.has(version)) return;
    void this.restore();
  };

  /** Restore the backup; a request while one runs (a key arriving) runs it again afterwards. */
  async restore() {
    if (this.restoring) {
      this.restoreAgain = true;
      return;
    }
    this.restoring = true;
    try {
      do {
        this.restoreAgain = false;
        this.set({ restore: { state: "running", progress: null } });
        try {
          await restoreBackup(
            this.client,
            (progress) => this.set({ restore: { state: "running", progress } }),
            this.ownWrite,
          );
          this.set({ restore: null });
        } catch (err) {
          this.set({ restore: { state: "failed", error: message(err) } });
        }
      } while (this.restoreAgain);
    } finally {
      this.restoring = false;
    }
  }
}

const controllers = new WeakMap<MatrixClient, Security>();

/** The client's security controller, made on first use. */
export function securityFor(client: MatrixClient): Security {
  let s = controllers.get(client);
  if (!s) {
    s = new Security(client);
    controllers.set(client, s);
  }
  return s;
}

function message(err: unknown): string {
  return (err as Error)?.message ?? String(err);
}

function cancelReason(request: VerificationRequest): string {
  switch (request.cancellationCode) {
    case "m.mismatched_sas":
      return "The emoji didn't match, so the devices weren't verified.";
    case "m.timeout":
      return "The other device didn't answer in time.";
    case "m.unknown_method":
    case "m.unexpected_message":
      return "The other device asked for a way of verifying that Aether doesn't support. Compare emoji instead.";
    default:
      return "Verification was cancelled.";
  }
}
