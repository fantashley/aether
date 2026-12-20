import { useEffect, useState } from "react";
import type { MatrixClient } from "matrix-js-sdk";
import { ClientContext } from "./matrix/hooks";
import { loadSession, signOut, startClient, type Session } from "./matrix/session";
import { Login } from "./components/Login";
import { Shell } from "./components/Shell";

export function App() {
  const [session, setSession] = useState<Session | null>(loadSession);
  const [client, setClient] = useState<MatrixClient | null>(null);

  useEffect(() => {
    if (!session) return;
    let active: MatrixClient | null = null;
    let cancelled = false;
    startClient(session).then((c) => {
      if (cancelled) return c.stopClient();
      active = c;
      setClient(c);
    });
    return () => {
      cancelled = true;
      active?.stopClient();
      setClient(null);
    };
  }, [session]);

  if (!session) return <Login onSignedIn={setSession} />;
  if (!client) return <Splash text="Connecting to your homeserver" />;

  return (
    <ClientContext.Provider value={client}>
      <Shell
        onSignOut={async () => {
          await signOut(client).catch(() => {});
          setSession(null);
        }}
      />
    </ClientContext.Provider>
  );
}

export function Splash({ text }: { text: string }) {
  return (
    <div className="splash">
      <div className="splash-orb" aria-hidden />
      <p>{text}</p>
    </div>
  );
}
