# Trial: Aether's encryption keys in a file a notification extension can share

For [#322](https://github.com/fantashley/aether/issues/322), step 2. **Not for merging:** nothing here ships.

**The question:** can Aether and an iPhone notification extension be one Matrix device, as in Element X, while Aether's encryption stays in the web view?

**The idea.** Moving the whole encryption engine to native code means standing in for about 47 methods and many live objects. Instead, only its storage moves. The engine (`matrix-sdk-crypto`, as WebAssembly) reaches everything it saves through one interface, `CryptoStore`. `wire` implements that by sending each call out of the page as bytes, and answers it on the native side from the SDK's own SQLite store. The extension opens the same file with the same SDK.

- `wire`: both ends of the bridge.
- `crypto-wasm.patch`: about 30 lines on `matrix-sdk-crypto-wasm` 19.3.1, the version Aether uses, adding `StoreHandle.openBridged`. matrix-js-sdk is unchanged.
- `native serve`: stands in for the app's native side. It holds the SDK's cross-process lock and generation counter, and refuses an engine that loaded before another process wrote (`STALE`).
- `native notify`: stands in for the extension, with `NotificationClient`, which Element X uses.
- `suite`: the SDK's own storage tests, run on the bridge.
- `app`: matrix-js-sdk in Node against a local Synapse.

Run it, after `npm ci` in the repo: `nix develop --impure -f shell.nix -c ./run.sh`

## What it doesn't show

- **iOS:** the extension's memory limit, how long a call from the web view to native code takes, and file protection while the phone is locked. `perf.mjs` only adds a made-up delay to each call.
- **The shared login:** the trial's access token never expires. Aether's renews itself, so the app and extension need a lock for that too.
- **Moving existing sign-ins,** and where the file's key is kept (here it's a constant).
- **Aether itself:** these are scripts using its SDK, not its interface. After `STALE` it would have to start its engine again.
- **IndexedDB:** timings are compared with a store in memory, not with what Aether uses today.
