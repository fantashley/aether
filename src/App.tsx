import { forgetDrafts } from "./components/drafts";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { leaveCalls } from "./matrix/callHost";
import { ClientContext } from "./matrix/hooks";
import {
  EncryptionNotStarted,
  StartStopped,
  endSessionLocally,
  loadSession,
  signOut,
  startClient,
  stopClient,
  type CryptoMode,
  type Session,
} from "./matrix/session";
import { keepAdminFor } from "./matrix/adminAccess";
import { canOwnDevices, claimDevice, deleteCryptoStore, type DeviceLock } from "./matrix/crypto";
import { STORAGE_KEY, readSession } from "./matrix/storage";
import { Login } from "./components/Login";
import { AdminPanel } from "./components/ServerAdmin";
import { Shell } from "./components/Shell";
import { SignOutHere } from "./components/SignOutHere";
import { reload } from "./components/HeldNotice";

export function App({ finishingSignIn }: { finishingSignIn: Promise<Session> | null }) {
  const [session, setSession] = useState<Session | null>(loadSession);
  const [client, setClient] = useState<MatrixClient | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  // Whether that was encryption: trying again then takes the page loading afresh.
  const [loadAgain, setLoadAgain] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!session) forgetDrafts();
  }, [session]);
  // Sessions whose client was started again by itself, and why: once each, so it can't go round.
  const startedAgain = useRef(new Set<string>());
  const [finishing, setFinishing] = useState(!!finishingSignIn);
  // Another tab owns this session's device (see crypto.ts), and "take" asks it to hand over.
  const [elsewhere, setElsewhere] = useState(false);
  const [claim, setClaim] = useState<"try" | "take">("try");

  // Back from browser sign-in: main.tsx already started finishing it.
  useEffect(() => {
    if (!finishingSignIn) return;
    let current = true;
    finishingSignIn.then(
      (s) => {
        if (!current) return;
        setNotice(null);
        setSession(s);
        setFinishing(false);
      },
      (err: Error) => {
        if (!current) return;
        setNotice(err.message || "Sign-in failed. Try again.");
        setFinishing(false);
      },
    );
    return () => {
      current = false;
    };
  }, [finishingSignIn]);

  // The running session's shutdown steps, for sign-out from the UI.
  const signOutRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    if (!session) return;
    const id = session.id;
    let lock: DeviceLock | null = null;
    let starting: Promise<MatrixClient> | null = null;
    let active: MatrixClient | null = null;
    let gone = false; // This effect's session is over here: no more UI updates from it.
    const abort = new AbortController();
    setStartError(null);
    setLoadAgain(false);
    setElsewhere(false);

    // Everything that stops this tab's use of the session runs in this one
    // chain, in order: hand-over, sign-out, the session ending, unmounting.
    // So the device can't change hands while its store is being deleted.
    let chain: Promise<void> = Promise.resolve();
    const step = (fn: () => Promise<void>): Promise<void> => (chain = chain.then(fn).catch(() => {}));

    // Stop the client, waiting for a start under way to settle first, so the
    // crypto store is closed when this resolves. (Awaits startClient's own
    // promise, never a handler of it, so a handler may call this.)
    // Any call is left first, unless the account can't be used any more.
    const stop = async (leave = true): Promise<MatrixClient | null> => {
      abort.abort();
      const c = active ?? (await starting?.catch(() => null)) ?? null;
      starting = null;
      active = null;
      if (c && leave) await leaveCalls(c).catch(() => {});
      if (c) await stopClient(c);
      if (!gone) setClient(null);
      return c;
    };

    const letGo = () => {
      lock?.release();
      lock = null;
    };

    // The session is over here: stopped, cleared locally (`remote` also signs
    // out at the server first), and this device's store deleted if this tab
    // owns it, before the lock goes.
    let ending = false;
    const end = (remote: boolean, notice: string | null) => {
      if (ending) return chain;
      ending = true;
      return step(async () => {
        try {
          const c = await stop(remote);
          if (remote) await signOut(c, session).catch(() => {});
          else await endSessionLocally(c, id).catch(() => {});
          if (lock) await deleteCryptoStore(id).catch(() => {});
        } finally {
          // Whatever failed above, the device and the screen are let go.
          letGo();
          if (!gone) {
            gone = true;
            setNotice(notice);
            setSession(null);
          }
        }
      });
    };
    const loggedOut = () => {
      keepAdminFor(null);
      void end(false, "Your session has ended (signed out elsewhere, or the token expired). Sign in again.");
    };
    signOutRef.current = () => end(true, null);

    // Another tab asked for the device: stop here, store closed, then let go.
    const handOver = () =>
      step(async () => {
        if (!lock) return;
        await stop();
        letGo();
        if (!gone) setElsewhere(true);
      });

    // Without a client running here (waiting, or showing "open in another
    // tab"), notice the session being signed out or replaced in another tab.
    const onStorage = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY && e.key !== null) return;
      const stored = readSession();
      if (!stored || stored.id !== id) loggedOut();
    };
    window.addEventListener("storage", onStorage);

    const start = (mode: CryptoMode) => {
      starting = startClient(session, loggedOut, mode, abort.signal, (why) => {
        const done = `${id} ${why}`;
        // (Aborted without being gone: another tab has the device now.)
        if (gone || ending || abort.signal.aborted || startedAgain.current.has(done)) return false;
        // Encryption may need it more than once: each time, the server has just said it may start, or a while has passed.
        if (why !== "keys" && why !== "unsaved") startedAgain.current.add(done);
        setAttempt((n) => n + 1);
        return true;
      });
      starting.then(
        (c) => {
          if (abort.signal.aborted) return; // stop() has it.
          active = c;
          setClient(c);
        },
        (err: { errcode?: string; message?: string }) => {
          if (abort.signal.aborted || err instanceof StartStopped) return;
          if (err?.errcode === "M_UNKNOWN_TOKEN") return loggedOut();
          setLoadAgain(err instanceof EncryptionNotStarted);
          setStartError(err?.message ?? "Couldn't start the client.");
        },
      );
    };

    if (!canOwnDevices()) {
      start({ without: "This browser can't coordinate Aether's tabs (no Web Locks), so encryption is off." });
    } else {
      claimDevice(id, { wait: claim === "take", onHandOver: handOver, signal: abort.signal }).then(
        (l) => {
          if (abort.signal.aborted || ending) return l?.release();
          if (!l) return setElsewhere(true);
          lock = l;
          // Signed out or replaced while this tab waited: don't start with it.
          const stored = readSession();
          if (!stored || stored.id !== id) return loggedOut();
          start("owned");
        },
        (err: Error) => {
          if (abort.signal.aborted || err?.name === "AbortError") return;
          setStartError(err?.message ?? "Couldn't claim this device.");
        },
      );
    }

    return () => {
      gone = true;
      // At once, not in the chain: a claim or start still under way must see
      // it before its next step (React remounts straight after this).
      abort.abort();
      window.removeEventListener("storage", onStorage);
      signOutRef.current = null;
      setClient(null);
      void step(async () => {
        await stop();
        letGo();
      });
    };
  }, [session, attempt, claim]);

  // Admin access goes with the session that asked for it, and with the view it's for.
  const adminFor = session && !elsewhere && !startError ? session.id : null;
  useEffect(() => keepAdminFor(adminFor), [adminFor]);
  // The view goes with its client, also when that's only started again. (Before the first one, admin access may be on its way.)
  useEffect(() => (client ? () => keepAdminFor(null) : undefined), [client]);

  // Sign out even when the homeserver can't be reached: the local session goes regardless.
  const signOutHere = async () => {
    setAsking(null);
    keepAdminFor(null);
    const run = signOutRef.current;
    if (run) await run();
    else if (session) await signOut(client, session).catch(() => {});
    setNotice(null);
    setSession(null);
  };

  // Asking first, for this session only: one that ends meanwhile takes its question along.
  const [asking, setAsking] = useState<{ id: string; from: HTMLElement | null } | null>(null);
  const askSignOut = () => session && setAsking({ id: session.id, from: document.activeElement as HTMLElement | null });
  const dontSignOut = useCallback(() => setAsking(null), []);
  const question = session && asking?.id === session.id && (
    <SignOutHere client={client} returnFocus={asking.from} onCancel={dontSignOut} onSignOut={() => void signOutHere()} />
  );

  if (finishing) return <Splash text="Finishing sign-in" />;
  if (!session) return <Login notice={notice} onSignedIn={(s) => (setNotice(null), setSession(s))} />;
  if (startError)
    return (
      <Splash text={loadAgain ? `Encryption couldn't start on this device, and messages fetched without it could become unreadable here: ${startError}` : `Couldn't connect: ${startError}`}>
        <button className="btn btn-primary btn-sm" onClick={loadAgain ? reload : () => setAttempt((n) => n + 1)}>
          Try again
        </button>
        <button className="btn btn-sm" onClick={askSignOut}>
          Sign out
        </button>
        {question}
      </Splash>
    );
  if (elsewhere)
    return (
      <Splash text="Aether is open in another tab. One tab at a time can use this device's encryption keys.">
        <button
          className="btn btn-primary btn-sm"
          onClick={() => {
            setClaim("take");
            setAttempt((n) => n + 1);
          }}
        >
          Use here
        </button>
        <button className="btn btn-sm" onClick={askSignOut}>
          Sign out
        </button>
        {question}
      </Splash>
    );
  if (!client) return <Splash patient text="Connecting to your homeserver" />;

  return (
    <ClientContext.Provider value={client}>
      <Shell onSignOut={askSignOut} oauth={session.oauth} />
      {/* Not in the shell: that may only be saying it can't connect, and admin access always has its view. */}
      <AdminPanel />
      {question}
    </ClientContext.Provider>
  );
}

/** How long a wait goes without words. */
export const SPLASH_QUIET_MS = 5_000;

/** `patient`: says what it's waiting for (and offers its buttons) only once the wait is a long one. */
export function Splash({ text, children, patient = false }: { text: string; children?: ReactNode; patient?: boolean }) {
  const [quiet, setQuiet] = useState(patient);
  useEffect(() => {
    if (!patient) return setQuiet(false);
    setQuiet(true);
    const timer = window.setTimeout(() => setQuiet(false), SPLASH_QUIET_MS);
    return () => window.clearTimeout(timer);
  }, [patient]);
  if (quiet && patient)
    return (
      <div className="splash" aria-busy="true">
        <div className="splash-orb" aria-hidden />
      </div>
    );
  return (
    <div className="splash">
      <div className="splash-orb" aria-hidden />
      <p>{text}</p>
      {children && <div className="splash-actions">{children}</div>}
    </div>
  );
}
