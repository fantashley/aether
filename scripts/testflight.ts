// Build the iOS app and upload it to TestFlight. Needs a Mac: see "TestFlight" in the README.
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const ROOT = join(import.meta.dirname, "..");
// What's built is a copy of the commit, so that it's exactly that, and nothing here is changed by it.
// Not inside the repository, whose settings would apply to it. Always in one place, as Xcode keeps files for each.
const COPY = join(homedir(), "Library/Caches/com.fantashley.aether.testflight");
const BUILT = "src-tauri/gen/apple/build";
const IPA = join(ROOT, BUILT, "arm64/Aether.ipa");

/** Has Xcode upload the archive as it is, keeping its build number: Xcode would otherwise pick its own. */
const UPLOAD_OPTIONS = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
`;

/** Signal every process in a group. Says whether there were any, which one that can't be signaled is too. */
function signalGroup(group: number, signal: NodeJS.Signals | 0): boolean {
  try {
    return process.kill(-group, signal);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** How long what's canceled gets to stop by itself. */
const GRACE = 10_000;
let group: number | undefined;
let canceled = false;
/** Something wouldn't stop, and may still be using the copy. */
let stuck = false;
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    canceled = true;
    const stopping = group;
    if (!stopping) return;
    signalGroup(stopping, signal);
    // npm waits for what it runs, and an upload can stall, so neither may ever stop by itself.
    setTimeout(() => group === stopping && signalGroup(stopping, "SIGKILL"), GRACE).unref();
  });

/** Wait for every process in a group to be gone. Says whether they are. */
async function groupGone(group: number, ms: number): Promise<boolean> {
  for (let waited = 0; signalGroup(group, 0); waited += 100) {
    if (waited >= ms) return false;
    await sleep(100);
  }
  return true;
}

/**
 * Run a command in the copy, to its end. However it ends, all it started has
 * stopped by then, or `stuck` is set. Fails if this script is canceled.
 */
async function run(command: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
  if (canceled) throw new Error("Canceled");
  // In a group of its own: npm doesn't pass a signal on to all it started.
  const child = spawn(command, args, { cwd: COPY, stdio: ["ignore", "inherit", "inherit"], detached: true, env: { ...process.env, ...env } });
  group = child.pid;
  let code: number | null;
  try {
    code = await new Promise<number | null>((done, fail) => child.on("error", fail).on("close", done));
    if (group && signalGroup(group, "SIGTERM") && !(await groupGone(group, GRACE))) {
      signalGroup(group, "SIGKILL");
      stuck = !(await groupGone(group, GRACE));
      if (stuck) throw new Error(`Some of what ${command} started won't stop (process group ${group}). Once it has, delete ${COPY}.`);
    }
  } finally {
    group = undefined;
  }
  if (canceled) throw new Error("Canceled");
  if (code !== 0) throw new Error(`${command} failed`);
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

/** Make the copy, which also keeps a second build from starting meanwhile. */
function makeCopy() {
  mkdirSync(dirname(COPY), { recursive: true });
  try {
    mkdirSync(COPY);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    throw new Error(`Another build is under way, or one was cut short. If none is, delete ${COPY} and try again.`);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const buildOnly = args.includes("--build-only");
  const unknown = args.find((arg) => arg !== "--build-only");
  if (unknown !== undefined) throw new Error(`Unknown option "${unknown}". The only one is --build-only.`);
  if (process.platform !== "darwin") throw new Error("Building for iOS needs a Mac.");
  if (git("rev-parse", "--is-shallow-repository") === "true") throw new Error("This clone is missing history, which the build number is counted from.");

  // Before the build, which takes minutes. With neither, Xcode's own account uploads it.
  const { APPLE_API_KEY_ID: key, APPLE_API_ISSUER_ID: issuer } = process.env;
  if (!buildOnly && !key !== !issuer) throw new Error(`${key ? "APPLE_API_ISSUER_ID" : "APPLE_API_KEY_ID"} isn't set. Uploading with an API key needs both it and ${key ? "APPLE_API_KEY_ID" : "APPLE_API_ISSUER_ID"}: set both, or neither to upload with the account signed in to Xcode.`);

  // Apple refuses a build number no higher than the last for the same version. The number of
  // commits goes up with every merge, and says which code a build came from. Tauri's own
  // --build-number adds a fourth part to the version, and Apple allows three.
  const commit = git("rev-parse", "HEAD");
  const build = git("rev-list", "--count", commit);
  console.log(`Build ${build}, from ${git("log", "-1", "--format=%h %s", commit)}`);
  if (git("status", "--porcelain")) console.log("What isn't committed is left out.");

  makeCopy();
  try {
    const source = join(COPY, "source.tar");
    await run("git", ["-C", ROOT, "archive", "--output", source, commit]);
    await run("tar", ["-xf", source]);
    await run("npm", ["ci"]);
    // Before the build, which takes minutes.
    await run("npm", ["run", "crypto:check", "--", "--latest"]);
    await run(
      "npm",
      ["run", "tauri", "--", "ios", "build", "--export-method", "app-store-connect", "--config", JSON.stringify({ bundle: { iOS: { bundleVersion: build } } })],
      { AETHER_BUILD: build },
    );
    await run("npm", ["run", "crypto:check", "--", "--built=ios"]);
    const ipa = join(COPY, BUILT, "arm64/Aether.ipa");
    mkdirSync(dirname(IPA), { recursive: true });
    copyFileSync(ipa, IPA);
    if (buildOnly) {
      console.log(`Built ${IPA}, and didn't upload it.`);
      return;
    }

    if (key && issuer) await run("xcrun", ["altool", "--upload-app", "--type", "ios", "--file", ipa, "--apiKey", key, "--apiIssuer", issuer]);
    else {
      const options = join(COPY, "UploadOptions.plist");
      writeFileSync(options, UPLOAD_OPTIONS);
      await run("xcodebuild", ["-exportArchive", "-archivePath", join(COPY, BUILT, "aether_iOS.xcarchive"), "-exportOptionsPlist", options, "-exportPath", join(COPY, "upload"), "-allowProvisioningUpdates"]);
    }
    console.log(`Uploaded build ${build}. Testers get it once Apple has processed it.`);
  } finally {
    if (!stuck) rmSync(COPY, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

try {
  await main();
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
