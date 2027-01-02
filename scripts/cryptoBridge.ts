// The iPhone app's crypto package, which keeps the keys in the app's file.
// See src-tauri/crypto-bridge/README.md.
//
//   npm run crypto:check               whether it goes with matrix-js-sdk, and is the one we published
//   npm run crypto:check -- --latest   and was built from the source that's here
//   npm run crypto:check -- --built    and is the only one in the build in dist
import { readdirSync, readFileSync } from "node:fs";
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

/** What's wrong with the crypto code of an iPhone build: it must have the one package. `wasm` is the build's WebAssembly files. */
export function builtProblems(wasm: Map<string, Buffer>, bridged: Buffer): string[] {
  const crypto = [...wasm].filter(([name]) => name.includes("crypto"));
  if (crypto.length !== 1) return [`The build has ${crypto.length} crypto packages, not 1: ${crypto.map(([name]) => name).join(", ")}`];
  return crypto[0]![1].equals(bridged) ? [] : [`The build's crypto package isn't ${BRIDGED}.`];
}

function main() {
  const args = process.argv.slice(2);
  const unknown = args.find((arg) => arg !== "--latest" && arg !== "--built");
  if (unknown !== undefined) throw new Error(`Unknown option "${unknown}". There are --latest and --built.`);
  const json = <T>(file: string) => JSON.parse(readFileSync(join(ROOT, file), "utf8")) as T;
  const found = problems(json<Lock>("package-lock.json"), args.includes("--latest") ? json<Source>("src-tauri/crypto-bridge/source.json") : undefined);
  if (args.includes("--built")) {
    const dist = join(ROOT, "dist/assets");
    const wasm = readdirSync(dist).filter((name) => name.endsWith(".wasm"));
    const bridged = readFileSync(join(ROOT, "node_modules", BRIDGED, "pkg/matrix_sdk_crypto_wasm_bg.wasm"));
    found.push(...builtProblems(new Map(wasm.map((name) => [name, readFileSync(join(dist, name))])), bridged));
  }
  if (found.length) throw new Error(found.join("\n"));
  console.log("The crypto packages are in order.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error((err as Error).message);
    process.exitCode = 1;
  }
}
