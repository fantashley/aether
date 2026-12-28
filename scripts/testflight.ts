// Build the iOS app for TestFlight, and upload it if there's an API key. Needs a Mac: see "TestFlight" in the README.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const APPLE = join(ROOT, "src-tauri/gen/apple");
const IPA = join(APPLE, "build/arm64/Aether.ipa");
const INFO = join(APPLE, "aether_iOS/Info.plist");

let running: ChildProcess | undefined;
let canceled = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    canceled = true;
    running?.kill(signal);
  });

/** Run a command to its end. Canceling this script stops it, and fails here, so what it changed can be put back. */
function run(command: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
  return new Promise((done, fail) => {
    if (canceled) return fail(new Error("Canceled"));
    running = spawn(command, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env } });
    running.on("error", fail);
    running.on("close", (code) => (canceled ? fail(new Error("Canceled")) : code === 0 ? done() : fail(new Error(`${command} failed`))));
  });
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

async function main() {
  if (process.platform !== "darwin") throw new Error("Building for iOS needs a Mac.");
  if (git("rev-parse", "--is-shallow-repository") === "true") throw new Error("This clone is missing history, which the build number is counted from.");

  // Before the build, which takes minutes. With neither, it's uploaded by hand.
  const { APPLE_API_KEY_ID: key, APPLE_API_ISSUER_ID: issuer } = process.env;
  if (!key !== !issuer) throw new Error(`${key ? "APPLE_API_ISSUER_ID" : "APPLE_API_KEY_ID"} isn't set. Uploading needs both it and ${key ? "APPLE_API_KEY_ID" : "APPLE_API_ISSUER_ID"}: set both, or neither to upload with Transporter.`);

  // Apple refuses a build number no higher than the last for the same version. The number of
  // commits goes up with every merge, and says which code a build came from. Tauri's own
  // --build-number adds a fourth part to the version, and Apple allows three.
  const build = git("rev-list", "--count", "HEAD");
  console.log(`Build ${build}, from ${git("log", "-1", "--format=%h %s")}`);

  // Building writes the build number into this file, which is in the repository.
  const info = readFileSync(INFO);
  try {
    await run(
      "npm",
      ["run", "tauri", "--", "ios", "build", "--export-method", "app-store-connect", "--config", JSON.stringify({ bundle: { iOS: { bundleVersion: build } } })],
      { AETHER_BUILD: build },
    );
  } finally {
    writeFileSync(INFO, info);
  }

  if (!key || !issuer) {
    console.log(`Built ${IPA}\nTo upload it, open it in Transporter (from the Mac App Store).`);
    return;
  }
  await run("xcrun", ["altool", "--upload-app", "--type", "ios", "--file", IPA, "--apiKey", key, "--apiIssuer", issuer]);
}

try {
  await main();
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
