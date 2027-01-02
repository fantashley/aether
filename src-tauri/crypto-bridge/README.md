# The crypto package with its keys in the app's file

On an iPhone, the notification extension has to read the same encryption keys as the app. It can't open the web view's storage, so the keys have to live in a file that both can. The crypto engine stays in the page, and its storage calls cross to the app:

- **`wire`** has both ends. In the page, `BridgeStore` turns each storage call into bytes. In the app, `serve` answers them from the SDK's SQLite store. Both must be built from the same source: every request opens with a hash of it (`wire`, `source.json` and the patch), and any other build's is refused.
- **`crypto-wasm.patch`** adds `StoreHandle.openBridged(call)` to [matrix-sdk-crypto-wasm](https://github.com/matrix-org/matrix-sdk-crypto-wasm). `call` takes a request's bytes and resolves to its answer's. Called with nothing, it says that a storage call failed: the engine must not be used after that, as it can go on past a key it couldn't save.
- **`suite`** runs the SDK's own storage tests across the bridge.

Only the iPhone app is to use this package. Everything else has upstream's. See [#322](https://github.com/fantashley/aether/issues/322).

## Building it

`source.json` names upstream's commit, the Rust version and our revision. `./build.sh` builds the package from that, with upstream's own release build, and runs upstream's tests. Then:

```sh
cargo test -p suite -- --test-threads=1   # Two of the SDK's tests share a file name
cargo build -p suite --example serve && node --test test.mjs
```

The "Crypto package" workflow does the same. On main it also publishes the package as a release, `crypto-wasm-<version>-aether.<revision>`, with an attestation of where it was built:

```sh
gh attestation verify <package>.tgz --repo fantashley/aether --source-ref refs/heads/main --signer-workflow fantashley/aether/.github/workflows/crypto-wasm.yml
```

## Changing it

- **After any change here but this file, or to the workflow,** raise `revision`. A published package is never replaced, and the workflow fails if its version is taken.
- **For a new upstream version,** set its version and commit and put `revision` back to 1. Pin the Matrix crates in `wire` and `suite` to the versions in upstream's `Cargo.lock`. If the patch no longer applies, make the change again in `upstream`, then `git -C upstream diff -- Cargo.lock Cargo.toml src > crypto-wasm.patch`. Compare the crates' features in upstream's `Cargo.toml` with `wire`'s, too: a field that only one side has would be lost.
- **If publishing fails,** rerun only the failed job. It may have made the tag already, and a rerun of all of them takes that for a published version.

## Using it

It takes two pull requests, since the package is only published from main:

1. The change here. Until the second one, the web view keeps the last package, and `npm run testflight` refuses to build.
2. The new package. Download it and check its attestation as above, before npm can run anything of it. Then `npm install --save-exact <the release's .tgz>`, and the new `npmDepsHash` in `flake.nix`. An update to matrix-js-sdk that needs the new version goes in here.

`vite.config.ts` puts it in place of upstream's in an iPhone build, for matrix-js-sdk as well. `npm run crypto:check` says whether it goes with matrix-js-sdk, and CI checks where it was built.
