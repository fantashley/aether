# Trial: Aether's encryption keys in a file a notification extension can share

For [#322](https://github.com/fantashley/aether/issues/322), step 2. **Not for merging:** nothing here ships.

**The question:** can Aether and an iPhone notification extension be one Matrix device, as in Element X, while Aether's encryption stays in the web view?

**The idea.** Moving the whole encryption engine to native code means standing in for about 47 methods and many live objects. Instead, only its storage moves. The engine (`matrix-sdk-crypto`, as WebAssembly) reaches everything it saves through one interface, `CryptoStore`. `wire` implements that by sending each call out of the page as bytes, and answers it on the native side from the SDK's own SQLite store. The extension opens the same file with the same SDK.

- `wire`: both ends of the bridge.
- `crypto-wasm.patch`: about 30 lines on `matrix-sdk-crypto-wasm` 19.3.1, the version Aether uses, adding `StoreHandle.openBridged`. matrix-js-sdk is unchanged.
- `native serve`: stands in for the app's native side. It answers one engine at a time, only while it owns the keys, and never again once another process has owned them (`STALE`).
- `native notify`: stands in for the extension, with `NotificationClient`, which Element X uses. If Aether has the keys, it leaves them alone.
- `suite`: the SDK's own storage tests, run on the bridge.
- `app`: matrix-js-sdk in Node against a local Synapse.

Run it, after `npm ci` in the repo: `nix develop --impure -f shell.nix -c ./run.sh`

## Rules the real thing would need

- **One owner at a time, by a file lock** the system holds (`owner.lock`), not the SDK's timed lease. A lease can run out in the middle of a write, and nothing makes a save take it: in matrix-sdk-crypto 0.21.0 that's left to the caller (seen by reading it, not tested here). Take the lock before opening the key file, and close the file before letting go. iOS keeps an extension's process for later pushes, so it must do this itself, not by exiting.
- **A client that can't save keys never syncs again.** matrix-js-sdk moves its sync position on, and saves it, even when storing a received key fails. The homeserver then deletes that key, and the message can never be read. So Aether checks that it still owns the keys before the SDK sees each sync response. Once any storage call fails, for whatever reason and on either side of the bridge, that client asks for no more syncs and saves no position, wherever Aether saves it (its store also saves every few minutes and when hidden). `resume.mjs` shows a key lost without this, and none with it: on coming back, in the middle of a sync, when native can't read a request, and when the page can't read an answer, which the engine doesn't report as a failed sync. The check belongs to one client's engine, not to whichever is newest.
- **No encryption, no sync.** If the extension still has the keys when Aether opens, encryption can't start. Aether today would go on without it, and lose any keys that arrive. It has to wait and try again instead.
- **On going to the background:** take in no more sync responses, but **finish the one being taken in**, until matrix-js-sdk saves its position; then hold back new storage calls, let those already sent finish, close the file, let go. Letting storage calls finish isn't enough: for each new session (a new sender, a known one's new device, or one remade after it broke), the engine saves the session before the room key that came in its first message, and can't decrypt that message twice (`resume.mjs`, "a new sender's first key"). The trial shows finishing the sync, and carrying on afterwards, in separate runs, not as one sequence. If no push came in meanwhile, the same client carries on (`resume.mjs`). iOS kills an app that is suspended holding a lock on a shared file, so this has to finish in time. If it doesn't, or Aether is killed there, the rule above still protects every key but those: the first from each new session in that sync, cut off before the last save. The extension has the same gap if iOS kills it there. From reading the engine, it's there with any store, so in Aether today and in Element X too; key backup or another device may still have the key. Closing it would take a change to the engine.
- **After a refusal, start a whole new client,** from the saved sync position. matrix-js-sdk can't restart encryption on a running one. Every push that the extension handles leads to this when Aether was only suspended.
- **Each engine has a number, and native answers only the newest.** Otherwise a reply that reaches the old client late could make it write its old state over the new one's.
- **The extension makes no identity in a file without Aether's keys.** (Here it does create the empty file.) The SDK would make a second identity for the same device in it, for example when a push comes after the update but before the keys have moved.
- **Pushes close together** must take turns inside the extension. Here a second one finds the keys taken after half a second, and would show no text.
- **With Aether open, it makes the notification itself.** The extension can't.
- **Verification requests that arrive with Aether closed** would be taken by the extension, which can't show them. They have to be passed on, or asked for again.
- **The homeserver must support simplified sliding sync.** On others, notifications stay as they are.

## What it doesn't show

- **Upkeep:** Aether would build its own copy of the crypto package, and every update of matrix-js-sdk would need the native side moved to the same release of matrix-rust-sdk.
- **iOS:** the extension's memory limit, how long a call from the web view to native code takes, and file protection while the phone is locked. `perf.mjs` only adds a made-up delay to each call.
- **The shared login:** the trial's access token never expires. Aether's renews itself, so the app and extension need a lock for that too.
- **Moving existing sign-ins,** and where the file's key is kept (here it's a constant).
- **Aether itself:** these are scripts using its SDK, not its interface. How long starting a new client takes with a real account isn't measured, and opening Aether may have to wait for the extension to finish.
- **An extension process used for several pushes:** here each push gets its own.
- **Batches:** the added delay runs in parallel for calls made at once, so `decrypt200` hides it. `decryptOne` (4 calls) is the honest figure.
- **IndexedDB:** timings are compared with a store in memory, not with what Aether uses today.
