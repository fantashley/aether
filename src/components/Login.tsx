import { useState, type FormEvent } from "react";
import { beginOAuthSignIn } from "../matrix/oauth";
import {
  loginWithAccessToken,
  loginWithPassword,
  probeHomeserver,
  type Session,
  type SignInOptions,
} from "../matrix/session";

function signInError(err: unknown): string {
  const e = err as { errcode?: string; message?: string };
  if (e?.errcode === "M_FORBIDDEN") return "That username and password don't match.";
  if (e?.errcode === "M_UNKNOWN_TOKEN") return "That access token isn't valid on this homeserver.";
  return e?.message || "Sign-in failed.";
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * Two steps: which homeserver, then how to sign in to it. Browser sign-in
 * (OAuth) comes first when the homeserver offers it; a password form only
 * when it accepts passwords; an access token always, as the fallback.
 */
export function Login({ onSignedIn, notice }: { onSignedIn(s: Session): void; notice?: string | null }) {
  const [homeserver, setHomeserver] = useState("matrix.org");
  const [options, setOptions] = useState<SignInOptions | null>(null);
  const [useToken, setUseToken] = useState(false);
  const [username, setUsername] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(signInError(err));
    } finally {
      setBusy(false);
    }
  }

  const findServer = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const found = await probeHomeserver(homeserver);
      setOptions(found);
      setUseToken(!found.oauth && !found.password);
      // A full user ID typed as the homeserver doubles as the username.
      if (homeserver.trim().startsWith("@") && !username) setUsername(homeserver.trim());
    });
  };

  const signIn = (e: FormEvent) => {
    e.preventDefault();
    if (!options) return;
    void run(async () => {
      onSignedIn(
        useToken
          ? await loginWithAccessToken(options.baseUrl, secret)
          : await loginWithPassword(options.baseUrl, username, secret),
      );
    });
  };

  const browserSignIn = () => {
    if (!options?.oauth) return;
    const metadata = options.oauth;
    // On success the page navigates away to the sign-in server.
    void run(() => beginOAuthSignIn(options.baseUrl, metadata));
  };

  const shownNotice = notice && !error && (
    <p className="form-error" role="status">
      {notice}
    </p>
  );
  const shownError = error && (
    <p className="form-error" role="alert">
      {error}
    </p>
  );

  if (!options) {
    return (
      <main className="login">
        <form className="login-card" onSubmit={findServer}>
          <h1 className="login-title">Aether</h1>
          <p className="login-sub">Sign in to your Matrix account.</p>
          {shownNotice}
          <label className="field">
            <span>Homeserver</span>
            <input
              value={homeserver}
              onChange={(e) => setHomeserver(e.target.value)}
              placeholder="matrix.org or @you:example.org"
              autoComplete="url"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
              autoFocus
            />
          </label>
          {shownError}
          <button className="btn btn-primary" disabled={busy}>
            {busy ? "Looking up…" : "Continue"}
          </button>
        </form>
      </main>
    );
  }

  const passwordForm = options.password && !useToken;
  return (
    <main className="login">
      <form className="login-card" onSubmit={signIn}>
        <h1 className="login-title">Aether</h1>
        <p className="login-sub">
          Signing in to <strong>{hostOf(options.baseUrl)}</strong>.{" "}
          <button
            type="button"
            className="btn-link"
            onClick={() => {
              setOptions(null);
              setSecret("");
              setError(null);
            }}
          >
            Change
          </button>
        </p>
        {shownNotice}

        {options.oauth && !useToken && (
          <button type="button" className="btn btn-primary" onClick={browserSignIn} disabled={busy} autoFocus>
            Continue with {hostOf(options.oauth.issuer)}
          </button>
        )}
        {options.oauthError && !useToken && (
          <p className="form-error">Browser sign-in isn't available: {options.oauthError}</p>
        )}

        {passwordForm && (
          <>
            {options.oauth && <p className="login-or">or sign in with a password</p>}
            <label className="field">
              <span>Username</span>
              <input
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                placeholder="alice or @alice:matrix.org"
                required
                autoFocus={!options.oauth}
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
        )}

        {useToken && (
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

        {!options.oauth && !options.password && (
          <p className="form-error">This homeserver doesn't offer a sign-in method Aether supports, so use an access token.</p>
        )}

        {shownError}

        {(passwordForm || useToken) && (
          <button className={`btn ${options.oauth && !useToken ? "" : "btn-primary"}`} disabled={busy}>
            {busy ? "Signing in…" : "Sign in"}
          </button>
        )}

        {(options.oauth || options.password) && (
          <button
            type="button"
            className="btn-link"
            onClick={() => {
              setUseToken(!useToken);
              setSecret("");
              setError(null);
            }}
          >
            {useToken ? "Back to the other sign-in options" : "Sign in with an access token instead"}
          </button>
        )}
      </form>
    </main>
  );
}
