import { useEffect, useRef, useState, type ReactNode } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "./matrix/hooks";
import {
  endSessionLocally,
  loadSession,
  signOut,
  startClient,
  stopClient,
  type CryptoMode,
  type Session,
} from "./matrix/session";
import { canOwnDevices, claimDevice, type DeviceLock } from "./matrix/crypto";
import { Login } from "./components/Login";
import { Shell } from "./components/Shell";

export function App({ finishingSignIn }: { finishingSignIn: Promise<Session> | null }) {
  const [session, setSession] = useState<Session | null>(loadSession);
  const [client, setClient] = useState<MatrixClient | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [finishing, setFinishing] = useState(!!finishingSignIn);
  // Another tab owns this session's device (see crypto.ts), and "take" asks it to hand over.
  const [elsewhere, setElsewhere] = useState(false);
  const [claim, setClaim] = useState<"try" | "take">("try");
  const ownsDevice = useRef(false);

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

  useEffect(() => {
    if (!session) return;
    let active: MatrixClient | null = null;
    let starting: Promise<unknown> | null = null;
    let lock: DeviceLock | null = null;
    let cancelled = false;
    const abort = new AbortController();
    setStartError(null);
    setElsewhere(false);

    const loggedOut = () => {
      if (cancelled) return;
      cancelled = true;
      // Let go of the device only once its store is deleted.
      const owned = lock;
      lock = null;
      ownsDevice.current = false;
      void endSessionLocally(active, session.id, !!owned).finally(() => owned?.release());
      setClient(null);
      setNotice("Your session has ended (signed out elsewhere, or the token expired). Sign in again.");
      setSession(null);
    };

    // Another tab asked for the device: stop here, store closed, before it's handed over.
    const handOver = async () => {
      cancelled = true;
      await starting?.catch(() => {});
      if (active) stopClient(active);
      active = null;
      lock = null;
      ownsDevice.current = false;
      setClient(null);
      setElsewhere(true);
    };

    const start = (mode: CryptoMode) => {
      starting = startClient(session, loggedOut, mode).then(
        (c) => {
          if (cancelled) return stopClient(c);
          active = c;
          setClient(c);
        },
        (err: { errcode?: string; message?: string }) => {
          if (cancelled) return;
          if (err?.errcode === "M_UNKNOWN_TOKEN") return loggedOut();
          setStartError(err?.message ?? "Couldn't start the client.");
        },
      );
    };

    if (!canOwnDevices()) {
      start({ without: "This browser can't coordinate Aether's tabs (no Web Locks), so encryption is off." });
    } else {
      claimDevice(session.id, { wait: claim === "take", onHandOver: handOver, signal: abort.signal }).then(
        (l) => {
          if (cancelled) return l?.release();
          if (!l) return setElsewhere(true);
          lock = l;
          ownsDevice.current = true;
          start("owned");
        },
        (err: Error) => {
          if (cancelled || err?.name === "AbortError") return;
          setStartError(err?.message ?? "Couldn't claim this device.");
        },
      );
    }

    return () => {
      cancelled = true;
      abort.abort();
      if (active) stopClient(active);
      setClient(null);
      ownsDevice.current = false;
      // A start still under way stops its client when it finishes (see start):
      // only then is the crypto store closed, and the device free for the next owner.
      const owned = lock;
      lock = null;
      void Promise.resolve(starting)
        .catch(() => {})
        .finally(() => owned?.release());
    };
  }, [session, attempt, claim]);

  // Sign out even when the homeserver can't be reached: the local session goes regardless.
  const signOutHere = async () => {
    if (session) await signOut(client, session, ownsDevice.current).catch(() => {});
    setNotice(null);
    setSession(null);
  };

  if (finishing) return <Splash text="Finishing sign-in" />;
  if (!session) return <Login notice={notice} onSignedIn={(s) => (setNotice(null), setSession(s))} />;
  if (startError)
    return (
      <Splash text={`Couldn't connect: ${startError}`}>
        <button className="btn btn-primary btn-sm" onClick={() => setAttempt((n) => n + 1)}>
          Try again
        </button>
        <button className="btn btn-sm" onClick={signOutHere}>
          Sign out
        </button>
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
        <button className="btn btn-sm" onClick={signOutHere}>
          Sign out
        </button>
      </Splash>
    );
  if (!client) return <Splash text="Connecting to your homeserver" />;

  return (
    <ClientContext.Provider value={client}>
      <Shell onSignOut={signOutHere} accountUrl={session.oauth?.accountUrl} />
    </ClientContext.Provider>
  );
}

export function Splash({ text, children }: { text: string; children?: ReactNode }) {
  return (
    <div className="splash">
      <div className="splash-orb" aria-hidden />
      <p>{text}</p>
      {children && <div className="splash-actions">{children}</div>}
    </div>
  );
}
