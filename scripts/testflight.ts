// Build the iOS app and upload it to TestFlight. Needs a Mac: see "TestFlight" in the README.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const APPLE = join(ROOT, "src-tauri/gen/apple");
const IPA = join(APPLE, "build/arm64/Aether.ipa");
const ARCHIVE = join(APPLE, "build/aether_iOS.xcarchive");
// Building writes the build number into the first, and the team into the second. Both are in the repository.
const CHANGED = [join(APPLE, "aether_iOS/Info.plist"), join(APPLE, "aether.xcodeproj/project.pbxproj")];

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

/** Upload with the account signed in to Xcode. */
async function uploadWithXcode() {
  const dir = mkdtempSync(join(tmpdir(), "aether-testflight-"));
  try {
    const options = join(dir, "UploadOptions.plist");
    writeFileSync(options, UPLOAD_OPTIONS);
    await run("xcodebuild", ["-exportArchive", "-archivePath", ARCHIVE, "-exportOptionsPlist", options, "-exportPath", join(dir, "export"), "-allowProvisioningUpdates"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const buildOnly = args.includes("--build-only");
  const unknown = args.find((arg) => arg !== "--build-only");
  if (unknown) throw new Error(`Unknown option ${unknown}. The only one is --build-only.`);
  if (process.platform !== "darwin") throw new Error("Building for iOS needs a Mac.");
  if (git("rev-parse", "--is-shallow-repository") === "true") throw new Error("This clone is missing history, which the build number is counted from.");

  // Before the build, which takes minutes. With neither, Xcode's own account uploads it.
  const { APPLE_API_KEY_ID: key, APPLE_API_ISSUER_ID: issuer } = process.env;
  if (!buildOnly && !key !== !issuer) throw new Error(`${key ? "APPLE_API_ISSUER_ID" : "APPLE_API_KEY_ID"} isn't set. Uploading with an API key needs both it and ${key ? "APPLE_API_KEY_ID" : "APPLE_API_ISSUER_ID"}: set both, or neither to upload with the account signed in to Xcode.`);

  // Apple refuses a build number no higher than the last for the same version. The number of
  // commits goes up with every merge, and says which code a build came from. Tauri's own
  // --build-number adds a fourth part to the version, and Apple allows three.
  const build = git("rev-list", "--count", "HEAD");
  console.log(`Build ${build}, from ${git("log", "-1", "--format=%h %s")}`);

  const before = CHANGED.map((file) => [file, readFileSync(file)] as const);
  try {
    await run(
      "npm",
      ["run", "tauri", "--", "ios", "build", "--export-method", "app-store-connect", "--config", JSON.stringify({ bundle: { iOS: { bundleVersion: build } } })],
      { AETHER_BUILD: build },
    );
  } finally {
    for (const [file, content] of before) writeFileSync(file, content);
  }

  if (buildOnly) {
    console.log(`Built ${IPA}, and didn't upload it.`);
    return;
  }
  if (key && issuer) await run("xcrun", ["altool", "--upload-app", "--type", "ios", "--file", IPA, "--apiKey", key, "--apiIssuer", issuer]);
  else await uploadWithXcode();
  console.log(`Uploaded build ${build}. Once Apple has processed it, answer its encryption questions under TestFlight in App Store Connect.`);
}

try {
  await main();
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
