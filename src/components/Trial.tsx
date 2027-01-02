import { useState } from "react";
import { useClient } from "../matrix/hooks";
import { begin, end, report, trialOn } from "../trial";

/** For a test build only, never merged (#322): the test account, with its message keys in the app's file. */
export function Trial() {
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [on, setOn] = useState(trialOn);
  const [token, setToken] = useState("");
  const [out, setOut] = useState("");
  const [copied, setCopied] = useState(false);
  const run = (what: string, job: () => Promise<string>) => async () => {
    setBusy(true);
    setCopied(false);
    setOut(`${what}…`);
    setOut(await job().catch((err: unknown) => `It failed: ${err instanceof Error ? err.message : String(err)}`));
    setOn(trialOn());
    setBusy(false);
  };
  return (
    <fieldset className="setting" disabled={busy}>
      <legend>Test build</legend>
      <p className="muted">Runs the test account beside yours, with its message keys in the app's own file. Your account and its keys aren't touched.</p>
      {!on && (
        <>
          <input className="input" type="password" autoComplete="off" placeholder="The test account's token" aria-label="The test account's token" value={token} onChange={(e) => setToken(e.target.value)} />
          <button className="btn" disabled={!token.trim()} onClick={run("Signing in", async () => begin(client.baseUrl, token).finally(() => setToken("")))}>
            1. Start the test account
          </button>
        </>
      )}
      <button className="btn" onClick={run("Reading", report)}>
        2. Show what happened
      </button>
      <button className="btn" onClick={run("Removing", end)}>
        3. Remove the test account from this iPhone
      </button>
      {out && (
        <>
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "text", fontSize: 12 }} role="status">
            {out}
          </pre>
          <button className="btn btn-sm" onClick={() => void navigator.clipboard.writeText(out).then(() => setCopied(true), () => setOut(`${out}\n(It couldn't be copied.)`))}>
            {copied ? "Copied" : "Copy"}
          </button>
        </>
      )}
    </fieldset>
  );
}
