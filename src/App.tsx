import { useEffect, useState, type ReactNode } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "./matrix/hooks";
import { endSessionLocally, loadSession, signOut, startClient, stopClient, type Session } from "./matrix/session";
import { Login } from "./components/Login";
import { Shell } from "./components/Shell";

export function App({ finishingSignIn }: { finishingSignIn: Promise<Session> | null }) {
  const [session, setSession] = useState<Session | null>(loadSession);
  const [client, setClient] = useState<MatrixClient | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [finishing, setFinishing] = useState(!!finishingSignIn);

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
    let cancelled = false;
    setStartError(null);

    const loggedOut = () => {
      if (cancelled) return;
      cancelled = true;
      void endSessionLocally(active, session.id);
      setClient(null);
      setNotice("Your session has ended (signed out elsewhere, or the token expired). Sign in again.");
      setSession(null);
    };

    startClient(session, loggedOut).then(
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
    return () => {
      cancelled = true;
      if (active) stopClient(active);
      setClient(null);
    };
  }, [session, attempt]);

  // Sign out even when the homeserver can't be reached: the local session goes regardless.
  const signOutHere = async () => {
    if (session) await signOut(client, session).catch(() => {});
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
