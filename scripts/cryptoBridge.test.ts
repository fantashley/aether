// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BRIDGED, builtProblems, type Lock, problems, UPSTREAM } from "./cryptoBridge.ts";

const url = (version: string) => `https://github.com/fantashley/aether/releases/download/crypto-wasm-${version}/fantashley-matrix-sdk-crypto-wasm-bridged-${version}.tgz`;
const lock = (upstream = "1.2.3", bridged = "1.2.3-aether.4", more: Lock["packages"] = {}): Lock => ({
  packages: {
    [`node_modules/${UPSTREAM}`]: { version: upstream },
    [`node_modules/${BRIDGED}`]: { version: bridged, resolved: url(bridged), integrity: "sha512-x" },
    ...more,
  },
});
const source = (version: string, revision: number) => ({ upstream: { version }, revision });

describe("the locked crypto packages", () => {
  it("are fine when they're the same version, each there once", () => {
    expect(problems(lock())).toEqual([]);
    expect(problems(lock(), source("1.2.3", 4))).toEqual([]);
  });

  it("aren't when matrix-js-sdk has moved on", () => {
    expect(problems(lock("1.3.0"))).toEqual([expect.stringContaining("needs version 1.3.0")]);
  });

  it("aren't when there's a second copy, or one is missing", () => {
    expect(problems(lock("1.2.3", "1.2.3-aether.4", { [`node_modules/matrix-js-sdk/node_modules/${UPSTREAM}`]: { version: "1.3.0" } }))).toEqual([expect.stringContaining("more than one")]);
    expect(problems({ packages: {} })).toEqual([expect.stringContaining("needs both")]);
  });

  it("aren't when ours is from elsewhere, or has no checksum", () => {
    expect(problems(lock("1.2.3", "1.2.3-aether.4", { [`node_modules/${BRIDGED}`]: { version: "1.2.3-aether.4", resolved: url("1.2.3-aether.3") } }))).toEqual([
      expect.stringContaining("isn't from its release"),
      expect.stringContaining("no checksum"),
    ]);
  });

  it("may be behind the source until an app is built", () => {
    for (const ahead of [source("1.2.3", 5), source("1.3.0", 4)]) expect(problems(lock(), ahead)).toEqual([expect.stringContaining("would refuse it")]);
  });
});

describe("a build", () => {
  const ours = Buffer.from("ours");
  const packages = new Map([[BRIDGED, ours], [UPSTREAM, Buffer.from("upstream's")]]);
  const other: [string, Buffer] = ["openjpeg-1.wasm", Buffer.from("images")];

  it("has the crypto package it should, and no other", () => {
    expect(builtProblems(new Map([["crypto_bg-1.wasm", ours], other]), BRIDGED, packages)).toEqual([]);
    expect(builtProblems(new Map([["crypto_bg-1.wasm", Buffer.from("upstream's")]]), BRIDGED, packages)).toEqual([expect.stringContaining("isn't")]);
    expect(builtProblems(new Map([["crypto_bg-1.wasm", ours], ["crypto_bg-2.wasm", ours]]), BRIDGED, packages)).toEqual([expect.stringContaining("2 crypto packages")]);
    expect(builtProblems(new Map([["crypto_bg-1.wasm", ours], ["module.wasm", Buffer.from("upstream's")]]), BRIDGED, packages)).toEqual([expect.stringContaining("2 crypto packages")]);
    expect(builtProblems(new Map([other]), BRIDGED, packages)).toEqual([expect.stringContaining("0 crypto packages")]);
  });
});

it("meets the same Matrix crates in the app as it was built with", () => {
  // What crosses to the app is their data: another version could read it wrongly.
  const crates = (lock: string) => {
    const text = readFileSync(join(import.meta.dirname, "../src-tauri", lock), "utf8");
    return [...text.matchAll(/name = "((?:matrix-sdk|ruma|vodozemac)[^"]*)"\nversion = "([^"]+)"/g)].map(([, name, version]) => `${name} ${version}`);
  };
  const built = crates("crypto-bridge/Cargo.lock");
  const app = crates("Cargo.lock");
  expect(app.length).toBeGreaterThan(8);
  expect(app.filter((crate) => !built.includes(crate))).toEqual([]);
});
