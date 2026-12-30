#!/usr/bin/env bash
# Builds both sides at once. Run inside the nix shell.
cd "$(dirname "$0")"; export CARGO_PROFILE_RELEASE_LTO=${LTO:-false} CARGO_PROFILE_RELEASE_CODEGEN_UNITS=${CGU:-16}
(env -u CARGO_PROFILE_RELEASE_LTO -u CARGO_PROFILE_RELEASE_CODEGEN_UNITS cargo build --release -p native >native.log 2>&1; echo "exit $?" >>native.log) &
(cd cwasm && cargo build --release --target wasm32-unknown-unknown >../wasm.log 2>&1 && wasm-bindgen --target bundler --weak-refs --out-dir pkg target/wasm32-unknown-unknown/release/matrix_sdk_crypto_wasm.wasm >>../wasm.log 2>&1; echo "exit $?" >>../wasm.log) &
wait; for l in native wasm; do echo "$l: $(tail -1 $l.log)"; grep -E '^error' -A8 $l.log | cut -c1-300; done
