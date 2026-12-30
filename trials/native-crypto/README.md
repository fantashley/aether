# Trial: Aether's encryption keys in a file a notification extension can share

For [#322](https://github.com/fantashley/aether/issues/322), step 2. **Not for merging:** nothing here ships.

**The question:** can Aether and an iPhone notification extension be one Matrix device, as in Element X, while Aether's encryption stays in the web view?

**The idea.** Moving the whole encryption engine to native code means standing in for about 47 methods and many live objects. Instead, only its storage moves. The engine (`matrix-sdk-crypto`, as WebAssembly) reaches everything it saves through one interface, `CryptoStore`. `wire` implements that by sending each call out of the page as bytes, and answers it on the native side from the SDK's own SQLite store. The extension opens the same file with the same SDK.

- `wire`: both ends of the bridge.
- `crypto-wasm.patch`: about 30 lines on `matrix-sdk-crypto-wasm` 19.3.1, the version Aether uses, adding `StoreHandle.openBridged`. matrix-js-sdk is unchanged.
- `native serve`: stands in for the app's native side. It answers only while it owns the keys, and never again once another process has owned them (`STALE`).
- `native notify`: stands in for the extension, with `NotificationClient`, which Element X uses. If Aether has the keys, it leaves them alone.
- `suite`: the SDK's own storage tests, run on the bridge.
- `app`: matrix-js-sdk in Node against a local Synapse.

Run it, after `npm ci` in the repo: `nix develop --impure -f shell.nix -c ./run.sh`

## Rules the real thing would need

- **One owner at a time, by a file lock** the system holds (`owner.lock`), not the SDK's timed lease. A lease can run out in the middle of a write, and the SDK's notification client saves some keys without taking it. Take the lock before opening the key file, and close the file before letting go. iOS keeps an extension's process for later pushes, so it must do this itself, not by exiting.
- **A client that lost the keys never syncs again.** matrix-js-sdk moves its sync position on, and saves it, even when storing a received key fails. The homeserver then deletes that key, and the message can never be read. So Aether checks that it still owns the keys before the SDK sees each sync response. Once any storage call is refused, that client asks for no more syncs and saves no position. `resume.mjs` shows a key lost without this, both on coming back and in the middle of a sync, and none lost with it.
- **On going to the background:** stop syncing, wait for what's under way, close the file, let go. iOS kills an app that is suspended holding a lock on a shared file, so this has to finish in time. If it doesn't, the rule above still protects the keys.
- **After a refusal, start a whole new client,** from the saved sync position. matrix-js-sdk can't restart encryption on a running one.
- **Pushes close together** must take turns inside the extension. Here a second one finds the keys taken after half a second, and would show no text.
- **With Aether open, it makes the notification itself.** The extension can't.
- **Verification requests that arrive with Aether closed** would be taken by the extension, which can't show them. They have to be passed on, or asked for again.
- **The homeserver must support simplified sliding sync.** On others, notifications stay as they are.

## What it doesn't show

- **Upkeep:** Aether would build its own copy of the crypto package, and every update of matrix-js-sdk would need the native side moved to the same release of matrix-rust-sdk.
- **iOS:** the extension's memory limit, how long a call from the web view to native code takes, and file protection while the phone is locked. `perf.mjs` only adds a made-up delay to each call.
- **The shared login:** the trial's access token never expires. Aether's renews itself, so the app and extension need a lock for that too.
- **Moving existing sign-ins,** and where the file's key is kept (here it's a constant).
- **Aether itself:** these are scripts using its SDK, not its interface. After `STALE` it would have to start its engine again.
- **Batches:** the added delay runs in parallel for calls made at once, so `decrypt200` hides it. `decryptOne` (4 calls) is the honest figure.
- **IndexedDB:** timings are compared with a store in memory, not with what Aether uses today.
