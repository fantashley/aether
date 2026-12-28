// Build the iOS app for TestFlight, and upload it if there's an API key. Needs a Mac: see "TestFlight" in the README.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const APPLE = join(ROOT, "src-tauri/gen/apple");
const IPA = join(APPLE, "build/arm64/Aether.ipa");
const INFO = join(APPLE, "aether_iOS/Info.plist");

function run(command: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  execFileSync(command, args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, ...env } });
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim();

function main() {
  if (process.platform !== "darwin") throw new Error("Building for iOS needs a Mac.");
  if (git("rev-parse", "--is-shallow-repository") === "true") throw new Error("This clone is missing history, which the build number is counted from.");

  // Apple refuses a build number no higher than the last for the same version. The number of
  // commits goes up with every merge, and says which code a build came from. Tauri's own
  // --build-number adds a fourth part to the version, and Apple allows three.
  const build = git("rev-list", "--count", "HEAD");
  console.log(`Build ${build}, from ${git("log", "-1", "--format=%h %s")}`);

  // Building writes the build number into this file, which is in the repository.
  const info = readFileSync(INFO);
  // Ctrl+C stops the build, but not this before it has put the file back.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => {});
  try {
    run(
      "npm",
      ["run", "tauri", "--", "ios", "build", "--export-method", "app-store-connect", "--config", JSON.stringify({ bundle: { iOS: { bundleVersion: build } } })],
      { AETHER_BUILD: build },
    );
  } finally {
    writeFileSync(INFO, info);
  }

  const { APPLE_API_KEY_ID: key, APPLE_API_ISSUER_ID: issuer } = process.env;
  if (!key || !issuer) {
    console.log(`Built ${IPA}\nTo upload it, open it in Transporter (from the Mac App Store).`);
    return;
  }
  run("xcrun", ["altool", "--upload-app", "--type", "ios", "--file", IPA, "--apiKey", key, "--apiIssuer", issuer]);
}

try {
  main();
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
