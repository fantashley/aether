import { invoke } from "@tauri-apps/api/core";
import { timed } from "../trialTimes";

// On an iPhone, a session's message keys can be in a file of the app's rather
// than in the web view's storage, so that its notification extension can read
// them too (#322). The crypto library still runs here; each of its storage calls
// goes to the app. The app answers one engine at a time: the one opened last,
// for as long as nothing else has used the file since.
//
// The library goes on past a key it couldn't save. So after any failure, its
// engine is over: nothing more of its is saved, no sync it was given counts as
// taken in, and another has to start from the position saved before that.

/** Why the app refused, as aether_keeper's `Refused` says it. */
type Why = "BUSY" | "STALE" | "MISSING" | "LATER" | "BROKEN";
export class AppKeysError extends Error {
  readonly why: Why;
  constructor(err: unknown) {
    const text = err instanceof Error ? err.message : String(err);
    const [, why, rest] = /^(?:.*?\b)?(BUSY|STALE|MISSING|LATER|BROKEN): ([\s\S]*)$/.exec(text) ?? [];
    super(rest ?? text);
    this.why = (why as Why | undefined) ?? "BROKEN";
  }
}

const ask = <T>(command: string, args?: Record<string, unknown> | Uint8Array, headers?: Record<string, string>) =>
  (command === "call_keys" || command === "has_keys" ? invoke<T>(`plugin:aether|${command}`, args, headers && { headers }) : timed(command, () => invoke<T>(`plugin:aether|${command}`, args, headers && { headers }))).catch((err) => {
    throw new AppKeysError(err);
  });

/** Whether the app has a file for this session. */
export const hasAppKeys = (sessionId: string) => ask<boolean>("has_keys", { session: sessionId });

/** Delete a session's file and its key, for good. If it fails, ask again later. */
export const removeAppKeys = (sessionId: string) => ask<void>("remove_keys", { session: sessionId });

type Call = (req?: Uint8Array) => Promise<Uint8Array | undefined>;

/** One engine's hold on a session's file. */
export class AppKeys {
  /** Why it's over, once it is. */
  lost: AppKeysError | null = null;
  /** Whether a sync it was given is still being taken in. */
  #taking = false;
  /** How many syncs it was to be given. */
  #syncs = 0;
  /** Resolves once the app has been told of the last one's end: it mustn't take that for the next one's. */
  #ended: Promise<unknown> = Promise.resolve();
  #whenLost = new Set<() => void>();
  readonly #engine: number;
  readonly #onLost: (why: AppKeysError) => void;

  private constructor(engine: number, onLost: (why: AppKeysError) => void) {
    this.#engine = engine;
    this.#onLost = onLost;
  }

  /** In place of any other engine. `mayCreate`: only for a device that has published no keys. `onLost` is told once. */
  static async open(s: { id: string; userId: string; deviceId: string }, mayCreate: boolean, onLost: (why: AppKeysError) => void): Promise<AppKeys> {
    const engine = await ask<number>("open_keys", { session: s.id, userId: s.userId, deviceId: s.deviceId, mayCreate });
    return new AppKeys(engine, onLost);
  }

  /** It's over: nothing more is asked of the app for it. */
  lose(err: unknown): AppKeysError {
    if (!this.lost) {
      this.lost = err instanceof AppKeysError ? err : new AppKeysError(err);
      this.#abandon();
      for (const fn of [...this.#whenLost]) fn();
      this.#onLost(this.lost);
    }
    return this.lost;
  }

  /** Call `fn` once it's over, until what this returns is called. */
  whenLost(fn: () => void): () => void {
    this.#whenLost.add(fn);
    return () => void this.#whenLost.delete(fn);
  }

  #end(): Promise<void> {
    this.#taking = false;
    const told = ask<void>("keys_sync_ends", { engine: this.#engine });
    this.#ended = told.catch(() => {});
    return told;
  }

  /** Nobody finishes taking in what it was given: the app needn't wait for it. */
  #abandon() {
    if (this.#taking) this.#end().catch(() => {});
  }

  /** What the library calls: with a request, or with nothing once a call of its failed. */
  readonly call: Call = async (req) => {
    if (!req) return void this.lose("BROKEN: The keys couldn't be read or saved.");
    if (this.lost) throw this.lost;
    try {
      // A copy: the library's memory may move while this is on its way.
      const answer = await timed("call_keys", async () => {
        const answer = new Uint8Array(await ask<ArrayBuffer>("call_keys", req.slice(), { engine: String(this.#engine) }));
        if (refused(answer)) throw new AppKeysError((JSON.parse(new TextDecoder().decode(answer)) as { Err: unknown }).Err);
        return answer;
      });
      // Another call may have failed meanwhile.
      if (this.lost) throw this.lost;
      return answer;
    } catch (err) {
      throw this.lose(err);
    }
  };

  /** Before the SDK is given a sync. Waits while the app is away. Throws if it mustn't have it, or no longer wants it. */
  async syncBegins(signal?: AbortSignal | null): Promise<void> {
    if (this.lost) throw this.lost;
    const sync = ++this.#syncs;
    await this.#ended;
    if (this.lost) throw this.lost;
    try {
      await ask<void>("keys_sync_begins", { engine: this.#engine });
      this.#taking = true;
    } catch (err) {
      throw this.lose(err);
    }
    if (signal?.aborted) {
      // The SDK gave up waiting. Nobody takes this one in, unless it has asked again since.
      if (this.lost) this.#abandon();
      else if (sync === this.#syncs) await this.#end().catch((err) => void this.lose(err));
      throw new DOMException("Aborted", "AbortError");
    }
    if (this.lost) {
      this.#abandon();
      throw this.lost;
    }
  }

  /** The SDK has taken in what it was given: `save` how far it got, and let the app close the file. */
  async syncEnds(save: () => Promise<unknown>): Promise<void> {
    if (this.lost) throw this.lost;
    if (!this.#taking) return;
    // If it can't be saved, the same sync comes again after a restart, and its keys are here already.
    await save().catch(() => {});
    if (this.lost) throw this.lost;
    await this.#end().catch((err) => {
      throw this.lose(err);
    });
    if (this.lost) throw this.lost;
  }
}

const ERR = new TextEncoder().encode('{"Err"');
const refused = (answer: Uint8Array) => ERR.every((b, i) => answer[i] === b);

/**
 * `start` the SDK's encryption on this file. The SDK can't be given a store: it
 * opens one in the web view's storage by its name. So for that name only, it
 * gets this one; and if it never asked, encryption isn't on it, and this throws.
 */
export async function startOn(file: AppKeys, prefix: string, start: () => Promise<void>): Promise<void> {
  // As the SDK loads it, once it's needed.
  const { StoreHandle } = await import("@matrix-org/matrix-sdk-crypto-wasm");
  const handles = StoreHandle as unknown as { openWithKey: (name: string, ...rest: unknown[]) => Promise<unknown>; openBridged?: (call: Call) => unknown };
  const { openWithKey, openBridged } = handles;
  if (!openBridged) throw new AppKeysError("BROKEN: This version of Aether can't use the app's file of keys.");
  let asked = false;
  const ours = async (name: string, ...rest: unknown[]) => {
    if (name !== prefix) return openWithKey.call(handles, name, ...rest);
    asked = true;
    return openBridged.call(handles, file.call);
  };
  handles.openWithKey = ours;
  try {
    await start();
  } finally {
    if (handles.openWithKey === ours) handles.openWithKey = openWithKey;
  }
  if (!asked) throw file.lose("BROKEN: Encryption started without the app's file of keys.");
  if (file.lost) throw file.lost;
}

const SYNC = /\/_matrix\/client\/[^/]+\/sync(\?|$)/;
const never = () => new Promise<never>(() => {});

/**
 * `send`, for a client whose keys may be in a file. Asking for a sync tells the
 * server that the last one arrived, and being given one leads the SDK to save
 * its keys. Once the file is lost, neither happens: such a request never ends.
 */
export function gateSyncs(send: typeof fetch, file: () => AppKeys | null, save: () => Promise<unknown>): typeof fetch {
  return async (input, init) => {
    const keys = file();
    if (!keys || !SYNC.test(input instanceof Request ? input.url : String(input))) return send(input, init);
    try {
      await keys.syncEnds(save);
    } catch {
      return never();
    }
    if (keys.lost) return never();
    // `send` may have more to do before the request goes out. If the file is
    // lost by then, it doesn't.
    const signal = new AbortController();
    const stop = () => signal.abort(init?.signal?.reason);
    const unwatch = keys.whenLost(stop);
    init?.signal?.addEventListener("abort", stop);
    if (init?.signal?.aborted) stop();
    try {
      const res = await send(input, { ...init, signal: signal.signal });
      // All of it first: the app waits for a sync that has begun before it lets go.
      const body = await res.arrayBuffer();
      if (res.ok) await keys.syncBegins(init?.signal);
      if (keys.lost) return never();
      return new Response(NO_BODY.has(res.status) ? null : body, { status: res.status, statusText: res.statusText, headers: res.headers });
    } catch (err) {
      if (keys.lost) return never();
      throw err;
    } finally {
      unwatch();
      init?.signal?.removeEventListener("abort", stop);
    }
  };
}
/** A response with one of these can't be made with a body. */
const NO_BODY = new Set([101, 204, 205, 304]);
