import { useState } from "react";
import { useClient } from "../matrix/hooks";
import { extensionLog, forget, setUp, timeCalls } from "../measure";

/** For a test build only, never merged (#322): what message text in notifications would cost this iPhone. */
export function Measure() {
  const client = useClient();
  const [busy, setBusy] = useState(false);
  const [out, setOut] = useState("");
  const [copied, setCopied] = useState(false);
  const run = (what: string, job: () => Promise<string>) => async () => {
    setBusy(true);
    setCopied(false);
    setOut(`${what}…`);
    setOut(await job().catch((err: unknown) => `It failed: ${err instanceof Error ? err.message : String(err)}`));
    setBusy(false);
  };
  return (
    <fieldset className="setting" disabled={busy}>
      <legend>Test build</legend>
      <p className="muted">Measures what showing message text would take, with made-up keys. Yours aren't touched. Keep Aether open while a step runs.</p>
      <button className="btn" onClick={run("Setting up", async () => `Set up in ${((await setUp(client.baseUrl)) / 1000).toFixed(1)} s. The next 30 notifications are measured.`)}>
        1. Set up
      </button>
      <button className="btn" onClick={run("Timing", timeCalls)}>
        2. Time the storage
      </button>
      <button className="btn" onClick={run("Reading", extensionLog)}>
        3. Show what notifications measured
      </button>
      <button className="btn" onClick={run("Removing", async () => (await forget(), "The test data is gone."))}>
        4. Remove the test data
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
