import { useState, type FormEvent } from "react";
import { loginWithAccessToken, loginWithPassword, type Session } from "../matrix/session";

export function Login({ onSignedIn, notice }: { onSignedIn(s: Session): void; notice?: string | null }) {
  const [mode, setMode] = useState<"password" | "token">("password");
  const [homeserver, setHomeserver] = useState("matrix.org");
  const [username, setUsername] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const session =
        mode === "password"
          ? await loginWithPassword(homeserver, username, secret)
          : await loginWithAccessToken(homeserver, secret);
      onSignedIn(session);
    } catch (err) {
      const e = err as { errcode?: string; message?: string };
      if (e.errcode === "M_FORBIDDEN") setError("That username and password don't match.");
      else if (e.errcode === "M_UNKNOWN_TOKEN") setError("That access token isn't valid on this homeserver.");
      else setError(e.message ?? "Sign-in failed.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <form className="login-card" onSubmit={submit}>
        <h1 className="login-title">Aether</h1>
        <p className="login-sub">Sign in to your Matrix account.</p>
        {notice && !error && (
          <p className="form-error" role="status">
            {notice}
          </p>
        )}

        <label className="field">
          <span>Homeserver</span>
          <input value={homeserver} onChange={(e) => setHomeserver(e.target.value)} autoComplete="url" required />
        </label>

        {mode === "password" ? (
          <>
            <label className="field">
              <span>Username</span>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                placeholder="alice or @alice:matrix.org"
                required
                autoFocus
              />
            </label>
            <label className="field">
              <span>Password</span>
              <input
                type="password"
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
          </>
        ) : (
          <label className="field">
            <span>Access token</span>
            <input
              type="password"
              value={secret}
              onChange={(e) => setSecret(e.target.value)}
              placeholder="syt_…"
              required
              autoFocus
            />
          </label>
        )}

        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}

        <button className="btn btn-primary" disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>

        <button
          type="button"
          className="btn-link"
          onClick={() => {
            setMode(mode === "password" ? "token" : "password");
            setSecret("");
            setError(null);
          }}
        >
          {mode === "password" ? "Sign in with an access token instead" : "Sign in with a password instead"}
        </button>
      </form>
    </main>
  );
}
