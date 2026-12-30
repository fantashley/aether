#!/usr/bin/env bash
# Builds the trial and runs all of it against a throwaway homeserver on
# localhost. Needs `npm ci` in the repo first, and Nix.
#   nix develop --impure -f shell.nix -c ./run.sh
set -euo pipefail
cd "$(dirname "$0")"; repo=$(cd ../.. && pwd)
if [ ! -d cwasm ]; then
  git clone -q --depth 1 --branch v19.3.1 https://github.com/matrix-org/matrix-sdk-crypto-wasm cwasm
  [ "$(git -C cwasm rev-parse HEAD)" = 459c3d3f70d682be97ce2ab14581bde31af22795 ]
  git -C cwasm apply ../crypto-wasm.patch
fi
# matrix-js-sdk exactly as Aether has it; only the crypto package is swapped.
mkdir -p app/node_modules/@matrix-org
for p in "$repo"/node_modules/*; do
  case ${p##*/} in matrix-js-sdk | @matrix-org) ;; *) ln -sfn "$p" "app/node_modules/${p##*/}" ;; esac
done
[ -d app/node_modules/matrix-js-sdk ] || cp -r "$repo/node_modules/matrix-js-sdk" app/node_modules/
diff -rq "$repo/node_modules/matrix-js-sdk" app/node_modules/matrix-js-sdk
ln -sfn ../../../cwasm app/node_modules/@matrix-org/matrix-sdk-crypto-wasm

(CARGO_TARGET_DIR=target-suite cargo test -p suite -- --test-threads=1 >suite.log 2>&1; echo "exit $?" >>suite.log) &
suite=$!
./build.sh
if curl -s http://127.0.0.1:18448 >/dev/null; then echo "Port 18448 is in use." >&2; exit 1; fi
mkdir -p hs && cd hs
[ -f homeserver.yaml ] || synapse_homeserver --server-name trial.test --config-path homeserver.yaml --generate-config --report-stats=no --data-directory "$PWD" >/dev/null 2>&1
synapse_homeserver -c homeserver.yaml -c ../homeserver.yaml >run.log 2>&1 &
hs=$!; trap 'kill $hs' EXIT; cd ..
for _ in $(seq 60); do curl -sf http://127.0.0.1:18448/_matrix/client/versions >/dev/null && break; sleep 0.5; done
kill -0 "$hs" # Ours, and running.
cd app; jobs=()
(timeout 60 node basics.mjs >../basics.out 2>&1; echo "exit $?" >>../basics.out) & jobs+=($!)
(timeout 115 node ext.mjs >../ext.out 2>&1; echo "exit $?" >>../ext.out) & jobs+=($!)
(timeout 60 node owner.mjs >../owner.out 2>&1; echo "exit $?" >>../owner.out) & jobs+=($!)
(timeout 60 node resume.mjs >../resume.out 2>&1; echo "exit $?" >>../resume.out) & jobs+=($!)
for w in 1 2 3; do (MODE=ext W=$w N=15 timeout 110 node turns.mjs >"../turns$w.out" 2>&1; echo "exit $?" >>"../turns$w.out") & jobs+=($!); done
(MODE=noext W=c N=15 timeout 110 node turns.mjs >../turnsc.out 2>&1; echo "exit $?" >>../turnsc.out) & jobs+=($!)
wait "${jobs[@]}" "$suite"
timeout 100 node perf.mjs >../perf.out 2>&1 || { echo 'FAILED: perf'; exit 1; } # Alone, so the times are clean.
cd ..; grep -E "^(test result|exit)" suite.log; grep -hE "PASS|FAIL|passed|rounds fine|^exit|Error" basics.out ext.out owner.out resume.out turns?.out | cut -c1-240; cat perf.out
# Each part wrote its own exit code: all of them count.
bad=$(grep -lE '^exit [^0]' suite.log native.log wasm.log basics.out ext.out owner.out resume.out turns?.out || true)
[ -z "$bad" ] || { echo "FAILED: $bad"; exit 1; }
[ "$(grep -hc '^exit 0' suite.log basics.out ext.out owner.out resume.out turns?.out | paste -sd+ | bc)" = 9 ]
echo "All passed."
