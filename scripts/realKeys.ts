// Aether's encryption with its keys in the app's file (#322), with nothing made
// up but the iPhone: the crypto library, the keeper of the file and a homeserver
// are the real ones. Needs Rust, and Synapse's `synapse_homeserver` in PATH.
//   npm run test:keys [-- <Vitest's arguments>]
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "aether-keys-"));
let synapse: ChildProcess | undefined;
let failed = true;
try {
  const args = ["build", "--locked", "-p", "aether-keeper", "--example", "app", "--message-format", "json-render-diagnostics"];
  const built = execFileSync("cargo", args, { cwd: join(root, "src-tauri"), encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 2 ** 28 });
  const app = built.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { executable?: string; target?: { name: string } }).find((m) => m.executable && m.target?.name === "app")?.executable;
  if (!app) throw new Error("Cargo didn't say where it put the app's stand-in.");

  const port = await new Promise<number>((ok, no) => {
    const s = createServer().once("error", no).listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });
  const config = join(dir, "homeserver.yaml");
  const made = spawnSync("synapse_homeserver", ["--server-name", "keys.test", "--config-path", config, "--generate-config", "--report-stats=no", "--data-directory", dir], { cwd: dir, encoding: "utf8" });
  if (made.status !== 0) throw new Error(`Synapse couldn't be set up: ${made.error?.message ?? made.stderr}`);
  const often = { per_second: 10_000, burst_count: 10_000 };
  // JSON is YAML too.
  writeFileSync(join(dir, "test.yaml"), JSON.stringify({
    listeners: [{ port, bind_addresses: ["127.0.0.1"], type: "http", tls: false, resources: [{ names: ["client"], compress: false }] }],
    trusted_key_servers: [],
    federation_domain_whitelist: [],
    // Else, asked the same again within two minutes, it gives the same answer: also with keys it has deleted.
    caches: { sync_response_cache_duration: "0s" },
    enable_registration: true,
    enable_registration_without_verification: true,
    rc_message: often,
    rc_registration: often,
    rc_login: { address: often, account: often },
    rc_joins: { local: often },
    rc_invites: { per_room: often, per_user: often, per_issuer: often },
  }));
  const log = join(dir, "synapse.log");
  const out = openSync(log, "w");
  synapse = spawn("synapse_homeserver", ["-c", config, "-c", join(dir, "test.yaml")], { cwd: dir, stdio: ["ignore", out, out] });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/_matrix/client/versions`).then((r) => r.ok, () => false)) break;
    if (i > 120 || synapse.exitCode !== null) throw new Error(`Synapse didn't start:\n${readFileSync(log, "utf8").slice(-2000)}`);
    await new Promise((ok) => setTimeout(ok, 500));
  }
  const ran = spawnSync(process.execPath, [join(root, "node_modules/vitest/vitest.mjs"), "run", "--config", "vitest.real.config.ts", ...process.argv.slice(2)], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, AETHER_KEYS_APP: app, AETHER_KEYS_DIR: dir, AETHER_KEYS_HOMESERVER: url },
  });
  failed = ran.status !== 0;
} finally {
  if (synapse && synapse.exitCode === null) {
    const gone = new Promise((ok) => synapse!.once("exit", ok));
    synapse.kill();
    await gone;
  }
  rmSync(dir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
