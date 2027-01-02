#!/usr/bin/env bash
# Builds the crypto package, with upstream's own release build, from the commit
# in source.json plus crypto-wasm.patch. Leaves the tarball in `out`.
# Needs Node, pnpm and the Rust version in source.json, with its wasm32-unknown-unknown target.
set -euo pipefail
cd "$(dirname "$0")"
commit=$(node -p "require('./source.json').upstream.commit")
version=$(node -p "const s = require('./source.json'); \`\${s.upstream.version}-aether.\${s.revision}\`")

rm -rf upstream out
git init -q upstream
git -C upstream fetch -q --depth 1 https://github.com/matrix-org/matrix-sdk-crypto-wasm "$commit"
git -C upstream checkout -q --detach FETCH_HEAD
[ "$(git -C upstream rev-parse HEAD)" = "$commit" ]
git -C upstream apply ../crypto-wasm.patch

cd upstream
export CARGO_NET_RETRY=5
cargo fetch --locked # The build below takes no such flag: fail here if the lockfile would change.
pnpm install --frozen-lockfile
pnpm build
git diff --exit-code --stat -- pnpm-lock.yaml
pnpm exec jest

# Under a name of its own, so that it's never taken for upstream's.
node - "$version" <<'JS'
const fs = require("node:fs");
const p = JSON.parse(fs.readFileSync("package.json", "utf8"));
p.name = "@fantashley/matrix-sdk-crypto-wasm-bridged";
p.version = process.argv[2];
p.description = "matrix-sdk-crypto-wasm, patched to keep its keys outside the page. Built for Aether.";
p.repository = { type: "git", url: "https://github.com/fantashley/aether", directory: "src-tauri/crypto-bridge" };
p.homepage = "https://github.com/fantashley/aether/tree/main/src-tauri/crypto-bridge";
delete p.scripts;
delete p.devDependencies;
fs.writeFileSync("package.json", JSON.stringify(p, null, 4) + "\n");
JS
mkdir ../out
npm pack --ignore-scripts --pack-destination ../out
