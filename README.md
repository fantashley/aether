# Aether

A Matrix chat client with a focus on looks: five theme presets (Aether, Daylight, Moss, Rosewater, Graphite) and three message layouts (Bubbles, Cards, Compact), all switchable from **Appearance** in the bottom-left corner.

Built with React, TypeScript, Vite and [matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk).

## Install it as an app

Aether is an installable web app: once installed it opens in its own window (or full screen on a phone), with its own icon, and no browser toolbar.

### Mac

- **Safari** (macOS Sonoma or later): open Aether, then choose **File → Add to Dock**, or click the Share button and choose **Add to Dock**. Name it and click **Add**. It appears in the Dock and in Applications.
- **Chrome or Edge:** click **Install** in the address bar (the screen-with-arrow icon), or open the browser's menu and choose **Cast, save, and share → Install page as app** (Chrome) or **More tools → Apps → Install this site as an app** (Edge). To keep its icon in the Dock after you quit it, right-click the icon and choose **Options → Keep in Dock**.
- **Firefox** can't install web apps on macOS. Open Aether in Safari once to add it to the Dock; you can keep using Firefox for everything else.

To remove it, drag its icon out of the Dock and delete it from Applications (Safari), or use **Uninstall** from the app's own menu (Chrome, Edge).

### iPhone and iPad

1. Open Aether in **Safari**. (On iOS 16.4 and later, Chrome, Edge and Firefox can do this too, through their own Share button.)
2. Tap the **Share** button (the square with an arrow), then **Add to Home Screen**. You may need to scroll down the list, or tap **More** first.
3. If you see **Open as Web App** (iOS 26 and later), leave it on. Tap **Add**.

It opens full screen, edge to edge, from its Home Screen icon. You'll need to sign in once in the installed app: it doesn't share Safari's session.

If an update changes how the app looks on the Home Screen (its icon, or how it draws under the status bar) and you don't see the change, press and hold the icon, choose **Remove App → Delete from Home Screen**, then add it again.

## Desktop and mobile apps

`src-tauri` wraps the same code as an app with [Tauri 2](https://v2.tauri.app). What an app does differently from a browser tab is in `src/native.ts`: browser sign-in comes back through the app's own address (`com.fantashley.aether:/`), links open in the browser, downloads ask where to go, and notifications are the system's. `src-tauri/plugins/aether` is what it needs of the system that Tauri's own plugins don't do safely: saving files whole or not at all, having a renewed sign-in on disk before it's used, keeping iOS from crashing on a tap on an old notification, and Apple's push notifications. The app's ID, `com.fantashley.aether`, can't change once it's in a store.

All of them need the latest stable [Rust](https://rustup.rs) (`rustup update stable`).

### Desktop

```bash
npm run tauri dev      # run with live reload
npm run tauri build    # installers, in src-tauri/target/release/bundle
```

Each build is for the system it runs on: Windows and Linux installers have to be built there. On a Mac, only a built app that has been opened once gets browser sign-in back, not `tauri dev`.

### iOS

Needs Xcode with an iOS platform, and `brew install xcodegen cocoapods libimobiledevice`. The Xcode project is in `src-tauri/gen/apple`.

```bash
npm run tauri ios dev "iPhone 18 Pro"    # in a simulator
```

For a real iPhone or TestFlight, sign in to Xcode under Settings → Accounts and set `APPLE_DEVELOPMENT_TEAM` to your team's ID. To run it on an iPhone connected to the Mac, with Developer Mode on (Settings → Privacy & Security):

```bash
npm run tauri ios dev
```

#### Push notifications

While the app isn't open, the homeserver sends notifications through a push gateway, [Sygnal](https://github.com/element-hq/sygnal) at `matrix.fantashley.com`, which has the key for Apple's push service. The gateway and Apple get the room's and the message's IDs, and nothing of the message. A build under another bundle ID needs its own key and gateway (`src/matrix/push.ts`), and its own app group (`RoomNames.swift` and `project.yml`).

A notification says "New message", and which room it's from. iOS starts a small extension for each one (`src-tauri/gen/apple/NotificationText`), which looks the room's name up in a list that Aether saves on the device while it's open. A room it doesn't have yet is left out.

Once nothing is unread any more, say because you read it all on another device, the gateway sends a silent push and the app takes its notifications down (`Push.swift`). It needs the gateway's `tell_when_all_read`, from a patch to Sygnal that isn't upstream. iOS may put a silent push off, and doesn't start an app for one that was swiped away: then they go when Aether is next opened, as they do while something else is still unread.

Builds run from Xcode use Apple's sandbox server, and TestFlight's the production one, so the gateway knows them as two apps. Your team's App ID needs the Push Notifications capability. Xcode adds the rest by itself when it signs: the extension's own App ID, and the app group `group.com.fantashley.aether` that both share.

To see one in a simulator without the gateway, turn on notifications in Aether, leave it, and send it one with a room's ID. `tag` is the one in `aether.push` in the page's local storage, which Safari's Develop menu shows; one with another tag doesn't name the room, and a tap on it only opens Aether.

```bash
echo '{"aps":{"alert":{"body":"New message"},"mutable-content":1},"room_id":"!room:example.org","event_id":"$event","tag":"..."}' | xcrun simctl push booted com.fantashley.aether -
```

#### TestFlight

Once:

- In [App Store Connect](https://appstoreconnect.apple.com), add an app with the bundle ID `com.fantashley.aether`, and under TestFlight, an internal group with automatic distribution.
- Register an iPhone or iPad with your team, by running the app on it as above. The build is signed for development first, and Apple refuses that for a team with no devices.

Then, from an up-to-date main, with `APPLE_DEVELOPMENT_TEAM` set:

```bash
npm run testflight                    # build and upload
npm run testflight -- --build-only    # leave out the upload
```

It builds a clean copy of the last commit, so what isn't committed is left out, and your checkout isn't changed. That takes a few minutes, and the result is also put in `src-tauri/gen/apple/build/arm64`.

The build number is the number of commits: Apple refuses one no higher than the last for the same version. A new build of the same version needs no release, only a new commit.

It uploads with the account signed in to Xcode. To use an API key instead, make one in App Store Connect under Users and Access → Integrations, save it as `~/.appstoreconnect/private_keys/AuthKey_<key ID>.p8`, and set `APPLE_API_KEY_ID` and `APPLE_API_ISSUER_ID`.

Testers get the build once Apple has processed it, and it expires after 90 days.

App Store Connect doesn't ask about encryption, as `ITSAppUsesNonExemptEncryption` in `src-tauri/gen/apple/project.yml` answers for every build: Aether uses only standard algorithms, which Apple needs no documents for. Before putting it on the App Store in France, or adding encryption of our own, [check that again](https://developer.apple.com/documentation/security/complying-with-encryption-export-regulations): France needs a declaration.

If signing fails with "unable to build chain to self-signed root", install the [Apple intermediate certificate](https://www.apple.com/certificateauthority/) that issued yours, such as Worldwide Developer Relations G3.

### Android

Needs JDK 21 (`brew install openjdk@21`), and from [Android Studio](https://developer.android.com/studio) or its command-line tools: an SDK Platform, Platform-Tools, Build-Tools, NDK, and the Emulator with a system image. The Android project is in `src-tauri/gen/android`.

```bash
export JAVA_HOME=/opt/homebrew/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home
export ANDROID_HOME=~/Library/Android/sdk
export NDK_HOME=$ANDROID_HOME/ndk/<version>
npm run tauri android dev                        # in an emulator, or on a phone over USB
npm run tauri android build -- --debug --apk     # an APK to install by hand
```

### Icons

To change the icon, make every platform's icons again. The App Store refuses an iOS icon with an alpha channel, which the first command writes, so take it out again (needs ImageMagick):

```bash
npm run tauri icon public/aether.svg -- --ios-color '#151B36'
magick mogrify -alpha off -define png:color-type=2 src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset/*.png
```

## Run it

Needs Node 22.22.2+ or 24.15+ (the test tools require it; `.nvmrc` pins one that's recent enough, for `nvm use`).

```bash
nvm use
npm install
npm run dev
```

Then open http://localhost:5173, enter your homeserver, and sign in in the browser (OAuth), with a username and password, or with an access token.

For browser sign-in during development, Aether registers itself with the sign-in server as a native app redirecting to `http://localhost:5173`. When served over HTTPS, it registers as a web app at its own origin.

Aether only talks to homeservers over HTTPS. The one exception is a homeserver on your own machine (`localhost`, `127.0.0.1` or `[::1]`), which may use plain HTTP for development. If a domain's `.well-known/matrix/client` can't be fetched or is invalid, sign-in stops rather than guessing; enter the homeserver's full `https://` address instead.

## Nix

`flake.nix` builds the static site as `packages.<system>.aether` (`nix build`), typechecking and running the tests on the way. You can serve its output with any static file server; it also has an overlay (`overlays.default`) and a dev shell with Node (`nix develop`).

After changing `package-lock.json`, update `npmDepsHash` in `flake.nix` with `nix run nixpkgs#prefetch-npm-deps -- package-lock.json`. CI fails until you do. Renovate (see `renovate.json5`) updates the hash itself in its own pull requests.

## Releasing

The website and every app share one version, `package.json`'s. What's new in each is in [CHANGELOG.md](CHANGELOG.md).

```bash
npm run release -- minor    # or patch, major, or a version like 1.0.0
```

This changes the version everywhere it's written, and drafts its notes from the pull requests merged since the last release. Edit them into something for the people who use Aether, and open a pull request; CI fails while they're a draft. Once it's merged, CI tags the version and publishes the notes as a [GitHub release](https://github.com/fantashley/aether/releases).

- **Patch** (0.1.1): only fixes
- **Minor** (0.2.0): something new
- **Major** (1.0.0): ready for everyone, and after that, a change people have to do something about

The version is at the bottom of your profile, with the commit it was built from on the website, or the build number in TestFlight. The website is deployed from main, so it can be ahead of the last release.

## Tests

```bash
npm test             # once
npm run test:watch   # while working
npm run test:keys    # an iPhone's message keys, on a real homeserver: needs Rust and Synapse
```

CI runs the typecheck, tests and build on every pull request and on main.

## What works

- **Signing in:** through the homeserver's OAuth 2.0 API (Matrix Authentication Service, matrix.org), with password and access-token sign-in as fallbacks; homeserver discovery
- **Your devices:** see where your account is signed in, rename a device, and sign it out (on the account's own site where the server uses OAuth)
- **Encryption:** end-to-end encrypted rooms; verifying this device with another session or the recovery key; setting up encryption and key backup for a new account; restoring message history from backup
- **Room list:** grouped into invites, favorites, people, rooms and low priority, with unread badges and a filter. Right-click a room to favorite it, move it to low priority, mark it read, choose whether all its messages notify you or only mentions, copy its link or leave it. Drag the edge to resize the sidebar.
- **Timeline:** day dividers, grouping, membership and room changes, scrolling back through history; each person in a 1:1 gets their own color
- **Messages:**
  - Sending text in Markdown, with code blocks and quotes, plus images and files, uploaded or pasted
  - Replies, quoting, editing and deleting your own messages
  - Voice messages: record, listen, then send; play them with their waveform
  - Emoji by name: type `:` and the start of it
  - Reactions with any emoji, with search, skin tones and recently used
  - Typing notices and read receipts
- **Images:** a viewer that fits them to the screen, with zoom to actual size and dragging to move around
- **Rooms:** starting a chat or a room, members, room settings, searching messages
- **Notifications:** for new messages, invites and calls. The iPhone and iPad app also gets them while it isn't open: those say which room, but not the message
- **Looks:** sanitized rich text, big emoji, authenticated media, five themes, three layouts

## Not yet

See the [open issues](https://github.com/fantashley/aether/issues) and the [roadmap](https://github.com/fantashley/aether/issues/19). Among them:

- Threads (modeled on Slack's)
- Spaces
- Linking to a message
- Seeing a person's details
- Reordering and resizing the room list's sections
- Searching as you type
