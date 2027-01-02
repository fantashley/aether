// The iPhone app's crypto package, which keeps the keys in the app's file.
// See src-tauri/crypto-bridge/README.md.
//
//   npm run crypto:check                   whether it goes with matrix-js-sdk, and is the one we published
//   npm run crypto:check -- --attested     and our workflow built it, on main. Needs gh, and installs nothing
//   npm run crypto:check -- --latest       and was built from the source that's here
//   npm run crypto:check -- --built=ios    and is the only one in the build in dist
//   npm run crypto:check -- --built=web    or that build has only upstream's
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
export const UPSTREAM = "@matrix-org/matrix-sdk-crypto-wasm";
export const BRIDGED = "@fantashley/matrix-sdk-crypto-wasm-bridged";

export interface Lock {
  packages: Record<string, { version?: string; resolved?: string; integrity?: string }>;
}
export interface Source {
  upstream: { version: string };
  revision: number;
}

/** What's wrong with the crypto packages in package-lock.json, if anything. `source` is what the package must be built from. */
export function problems(lock: Lock, source?: Source): string[] {
  const copies = (name: string) => Object.entries(lock.packages).filter(([path]) => path.endsWith(`node_modules/${name}`)).map(([, entry]) => entry);
  const [upstream, ...more] = copies(UPSTREAM);
  const [bridged, ...others] = copies(BRIDGED);
  if (!upstream?.version || !bridged?.version) return [`package-lock.json needs both ${UPSTREAM} and ${BRIDGED}.`];
  const found: string[] = [];
  // Two would each have their own memory, and not know each other's objects.
  if (more.length || others.length) found.push("package-lock.json has more than one copy of a crypto package.");
  const [, version, revision] = /^(.+)-aether\.(\d+)$/.exec(bridged.version) ?? [];
  if (version !== upstream.version)
    found.push(`matrix-js-sdk needs version ${upstream.version} of ${UPSTREAM}, and the iPhone's is made from ${version ?? bridged.version}. Build it from the new version first.`);
  const release = `https://github.com/fantashley/aether/releases/download/crypto-wasm-${bridged.version}/fantashley-matrix-sdk-crypto-wasm-bridged-${bridged.version}.tgz`;
  if (bridged.resolved !== release) found.push(`${BRIDGED} isn't from its release: ${bridged.resolved}`);
  if (!bridged.integrity?.startsWith("sha512-")) found.push(`${BRIDGED} has no checksum in package-lock.json.`);
  if (source && (source.upstream.version !== version || String(source.revision) !== revision))
    found.push(`The source is at ${source.upstream.version}-aether.${source.revision}, and package.json has ${bridged.version}. The app would refuse it: once the new one is published, put it in package.json.`);
  return found;
}

/** What's wrong with a build's crypto code: it must have the one package. `wasm` is the build's WebAssembly files, and `packages` each crypto package's. */
export function builtProblems(wasm: Map<string, Buffer>, name: string, packages: Map<string, Buffer>): string[] {
  const crypto = [...wasm].filter(([file, its]) => file.includes("crypto") || [...packages.values()].some((known) => known.equals(its)));
  if (crypto.length !== 1) return [`The build has ${crypto.length} crypto packages, not 1: ${crypto.map(([name]) => name).join(", ")}`];
  return packages.get(name)?.equals(crypto[0]![1]) ? [] : [`The build's crypto package isn't ${name}.`];
}

/** Fails unless the release is what package-lock.json has, and our workflow built it on main. */
async function attested({ resolved, integrity }: Lock["packages"][string]) {
  const res = await fetch(resolved!);
  if (!res.ok) throw new Error(`${resolved} answered ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== integrity) throw new Error("The release isn't what package-lock.json has.");
  const dir = mkdtempSync(join(tmpdir(), "crypto-"));
  try {
    const file = join(dir, "package.tgz");
    writeFileSync(file, bytes);
    const workflow = "fantashley/aether/.github/workflows/crypto-wasm.yml";
    execFileSync("gh", ["attestation", "verify", file, "--repo", "fantashley/aether", "--source-ref", "refs/heads/main", "--signer-workflow", workflow], { stdio: "inherit" });
  } finally {
    rmSync(dir, { recursive: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.find((arg) => !["--attested", "--latest", "--built=ios", "--built=web"].includes(arg));
  if (unknown !== undefined) throw new Error(`Unknown option "${unknown}". There are --attested, --latest, --built=ios and --built=web.`);
  const json = <T>(file: string) => JSON.parse(readFileSync(join(ROOT, file), "utf8")) as T;
  const lock = json<Lock>("package-lock.json");
  const found = problems(lock, args.includes("--latest") ? json<Source>("src-tauri/crypto-bridge/source.json") : undefined);
  for (const [option, name] of [["--built=ios", BRIDGED], ["--built=web", UPSTREAM]] as const) {
    if (!args.includes(option)) continue;
    const dist = join(ROOT, "dist");
    const wasm = readdirSync(dist, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".wasm"));
    const packages = [UPSTREAM, BRIDGED].map((each) => [each, readFileSync(join(ROOT, "node_modules", each, "pkg/matrix_sdk_crypto_wasm_bg.wasm"))] as const);
    found.push(...builtProblems(new Map(wasm.map((file) => [file, readFileSync(join(dist, file))])), name, new Map(packages)));
  }
  if (found.length) throw new Error(found.join("\n"));
  if (args.includes("--attested")) await attested(lock.packages[`node_modules/${BRIDGED}`]!);
  console.log("The crypto packages are in order.");
}

// By its real path: started through a link, it would otherwise check nothing, and seem to pass.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    await main();
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}
