// For a test build only, never merged: https://github.com/fantashley/aether/issues/322
// The test account beside the person's own, with its message keys in the app's
// file. Nothing of the person's own sign-in is used or changed by it.
import { ClientEvent, Direction, MatrixEvent, MatrixEventEvent, SyncState, createClient, type IEvent, type MatrixClient, type SyncStateData } from "matrix-js-sdk";
import { deleteCryptoStore, encryptionUnavailable } from "./matrix/crypto";
import { startClient, stopClient } from "./matrix/session";
import { type Session, randomId } from "./matrix/storage";
import { syncsHeld } from "./matrix/syncHold";
import { safe, scrub, times, told } from "./trialTimes";

const KEY = "aether.trial";
/** Only this account, so that nobody puts their own here. */
const WHO = "@aether-test:";
interface Trial {
  session: Session;
  /** When it had first synced: messages from then on are to be read. */
  since?: number;
  /** It's being removed, which goes on at the next start if it's cut short. */
  ending?: true;
  /** What happened, over every start of the app. What's noted just before the app is closed may be lost. */
  log: string[];
  dropped: number;
  /** How long things took, for each start of the app. */
  starts: Record<string, string[]>;
}

/** Nothing here may throw as the app starts, which would keep all of it from opening. */
function load(): Trial | null {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "null") as Trial | null;
  } catch {
    return null;
  }
}
export const trialOn = () => load() !== null;
function change(fn: (trial: Trial) => void) {
  const trial = load();
  if (!trial) return;
  fn(trial);
  try {
    localStorage.setItem(KEY, JSON.stringify(trial));
  } catch (err) {
    notSaved = safe(err);
  }
}
/** Why some of what happened isn't in the log. */
let notSaved = "";
const clock = (ms = Date.now()) => new Date(ms).toISOString().slice(5, 23);
const launched = clock();

function note(what: string) {
  console.info("trial:", scrub(what));
  change((trial) => {
    trial.log.push(`${clock()} ${scrub(what)}`);
    trial.dropped += Math.max(0, trial.log.length - 400);
    trial.log = trial.log.slice(-400);
  });
}
told.note = note;

function keepTimes() {
  const lines = [...times].map(([what, { n, worked, failed, took }]) => {
    const sorted = [...took].sort((a, b) => a - b);
    return `${what}: ${n} times, ${failed} FAILED, ${n - worked - failed} not done${sorted.length ? `; of the last ${sorted.length} that worked, half within ${sorted[sorted.length >> 1]!.toFixed(1)} ms, slowest ${sorted.at(-1)!.toFixed(0)} ms` : ""}`;
  });
  change((trial) => (trial.starts[launched] = lines));
}

/** One thing at a time: starting, stopping, signing in and removing. */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const mine = last.then(job);
  last = mine.catch(() => {});
  return mine;
}

/** Aborted once it's to stop. */
let current: AbortController | null = null;
let client: MatrixClient | null = null;
let state: { now: SyncState | null; synced: number | null } = { now: null, synced: null };

/** Reasons to start again that could come back every time: as in App.tsx, once for each. */
const once = new Set<string>();

/** Why it couldn't, if so. */
async function start(): Promise<string | void> {
  const trial = load();
  if (!trial || trial.ending || current) return;
  const mine = (current = new AbortController());
  const mySync = (state = { now: null, synced: null } as typeof state);
  const again = (why: string) => {
    if (mine.signal.aborted || once.has(why)) return false;
    if (why !== "keys" && why !== "taken" && why !== "unsaved") once.add(why);
    note(`Starts again: ${why}`);
    void inTurn(async () => {
      if (current !== mine) return;
      await stop();
      await start();
    });
    return true;
  };
  try {
    const c = await startClient(trial.session, () => note("SIGNED OUT"), "owned", mine.signal, again);
    if (mine.signal.aborted) return void (await stopClient(c));
    client = c;
    note(`Started. ${encryptionUnavailable(c) ?? "Encryption is on."} ${syncsHeld(c) ?? ""}`);
    const onSync = (now: SyncState | null, _was?: SyncState | null, data?: SyncStateData | null) => {
      if (data?.fromCache) return; // Only the saved rooms: the server hasn't been reached.
      if (now === SyncState.Syncing || now === SyncState.Prepared) {
        if (mySync.synced === null) note("Synced");
        mySync.synced = Date.now();
        change((t) => (t.since ??= Date.now()));
      } else if (now !== mySync.now && now !== SyncState.Stopped) note(`Sync: ${now}`);
      mySync.now = now;
    };
    c.on(ClientEvent.Sync, onSync);
    onSync(c.getSyncState(), null, c.getSyncStateData());
    c.on(MatrixEventEvent.Decrypted, (e) => {
      if (e.isDecryptionFailure() && e.getTs() > (load()?.since ?? Infinity)) note(`UNREADABLE for now: ${e.getId()} sent ${clock(e.getTs())}: ${e.decryptionFailureReason}`);
    });
  } catch (err) {
    if (mine.signal.aborted) return;
    note(`COULDN'T START: ${safe(err)}`);
    current = null;
    setTimeout(() => void inTurn(start), 30_000);
    return safe(err);
  }
}

async function stop() {
  current?.abort();
  current = null;
  const c = client;
  client = null;
  if (c) await stopClient(c);
}

document.addEventListener("visibilitychange", () => {
  if (!trialOn()) return;
  note(document.visibilityState === "hidden" ? "Put away" : "Back");
  keepTimes();
});
setInterval(() => trialOn() && keepTimes(), 30_000);
if (trialOn()) {
  note("Aether was started");
  void inTurn<unknown>(() => (load()?.ending ? remove() : start())).catch((err) => note(`FAILED at the start: ${safe(err)}`));
}

/** Sign the test account in with its token. */
export const begin = (baseUrl: string, given: string): Promise<string> =>
  inTurn(async () => {
    if (load()) return "It's on already.";
    const token = given.trim();
    const who = await createClient({ baseUrl, accessToken: token }).whoami();
    if (!who.user_id.startsWith(WHO) || !who.device_id) throw new Error("That's not a token of the test account.");
    const session: Session = { id: `trial-${randomId()}`, baseUrl, userId: who.user_id, accessToken: token, deviceId: who.device_id, keysIn: "file" };
    localStorage.setItem(KEY, JSON.stringify({ session, log: [], dropped: 0, starts: {} } satisfies Trial));
    const failed = await start();
    if (failed) return `It COULDN'T START, and is tried again every 30 seconds: ${failed}`;
    return "Started. Show what happened, in a moment, says whether it works.";
  }).catch((err) => {
    throw new Error(safe(err));
  });

/** "1-3, 5" */
function ranges(all: number[]): string {
  const out: [number, number][] = [];
  for (const n of [...new Set(all)].sort((a, b) => a - b)) {
    const end = out.at(-1);
    if (end && end[1] === n - 1) end[1] = n;
    else out.push([n, n]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ") || "none";
}

/**
 * Every encrypted message that the server has since the test account first
 * synced here, read with the keys here, whatever the app has shown or fetched.
 */
async function readAll(c: MatrixClient, since: number): Promise<string[]> {
  const lines: string[] = [];
  for (const room of c.getRooms()) {
    if (room.getMyMembership() !== "join" || !room.hasEncryptionStateEvent()) continue;
    const read: number[] = [];
    const unreadable: string[] = [];
    let all = 0;
    let other = 0;
    let from: string | null = null;
    for (let more = true; more; ) {
      const page = await c.createMessagesRequest(room.roomId, from, 100, Direction.Backward);
      for (const raw of page.chunk as IEvent[]) {
        if (raw.origin_server_ts < since) more = false;
        else if (raw.type === "m.room.encrypted" && raw.content?.ciphertext) {
          all++;
          const e = new MatrixEvent({ ...raw, room_id: room.roomId });
          await c.decryptEventIfNeeded(e);
          const n = /^trial (\d+)$/.exec(String(e.getClearContent()?.body ?? ""))?.[1];
          if (e.isDecryptionFailure() || !e.getClearContent()) unreadable.push(`UNREADABLE ${raw.event_id} sent ${clock(raw.origin_server_ts)}: ${e.decryptionFailureReason ?? "not decrypted"}`);
          else if (n) read.push(Number(n));
          else other++;
        }
      }
      if (!page.end || page.end === from) more = false;
      from = page.end ?? null;
    }
    lines.push(`The server has ${all} encrypted messages since ${clock(since)}: ${all - unreadable.length} read, ${unreadable.length} UNREADABLE. Numbers read: ${ranges(read)}${other ? `, and ${other} without one` : ""}`, ...unreadable.reverse());
  }
  return lines.length ? lines : ["NO encrypted room was found."];
}

export async function report(): Promise<string> {
  keepTimes();
  const trial = load();
  if (!trial) return "It's off.";
  const c = client;
  const lines: string[] = [];
  if (trial.ending) lines.push("It's being removed.");
  else if (!c) lines.push(current ? "It's STILL STARTING." : "It ISN'T RUNNING.");
  else {
    lines.push(`Encryption: ${encryptionUnavailable(c) ? `OFF: ${encryptionUnavailable(c)}` : "on"}. ${syncsHeld(c) ? `SYNCING IS HELD: ${syncsHeld(c)}` : ""}`);
    lines.push(state.synced === null ? "It HASN'T SYNCED since it started." : `Sync: ${state.now}, last done ${clock(state.synced)}.`);
    if (trial.since && c.getCrypto()) lines.push(...(await readAll(c, trial.since).catch((err) => [`The messages COULDN'T BE CHECKED: ${safe(err)}`])));
    else lines.push("No messages could be checked.");
  }
  for (const [at, all] of Object.entries(trial.starts)) lines.push(`-- Aether started ${at}`, ...all);
  lines.push(`-- What happened${trial.dropped ? ` (the first ${trial.dropped} lines are gone)` : ""}`, ...trial.log);
  if (notSaved) lines.unshift(`Some of what happened COULDN'T BE NOTED: ${notSaved}`);
  return scrub(lines.join("\n"));
}

/** Only from `inTurn`, once it's marked as ending. */
async function remove(): Promise<string> {
  const trial = load();
  if (!trial) return "It's off.";
  await stop();
  const { id, baseUrl, accessToken } = trial.session;
  await deleteCryptoStore(id);
  await createClient({ baseUrl, accessToken })
    .logout()
    .catch((err: { errcode?: string }) => {
      if (err.errcode !== "M_UNKNOWN_TOKEN") throw err;
    });
  localStorage.removeItem(KEY);
  // Another one starts afresh.
  times.clear();
  once.clear();
  notSaved = "";
  return "The test account and its keys are gone from this iPhone.";
}

/** Sign the test account out, and delete all of this. If it fails, it can be asked for again, and is at the next start. */
export function end(): Promise<string> {
  // Not with change(): if this can't be saved, nothing may be removed yet.
  const mark = () => {
    const trial = load();
    if (trial) localStorage.setItem(KEY, JSON.stringify({ ...trial, ending: true } satisfies Trial));
    current?.abort(); // What's starting needn't be waited for.
  };
  try {
    mark();
  } catch {
    // It's tried again below, which says so if it fails.
  }
  return inTurn(async () => {
    mark();
    return remove();
  }).catch((err) => {
    note(`NOT REMOVED YET: ${safe(err)}`);
    throw new Error(`Not all of it is removed yet: ${safe(err)}`);
  });
}
