# Aether

A Matrix chat client with a focus on looks: five theme presets (Aether, Daylight, Moss, Rosewater, Graphite) and three message layouts (Bubbles, Cards, Compact), all switchable from **Appearance** in the bottom-left corner.

Built with React, TypeScript, Vite and [matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk).

## Install it as an app

Aether is an installable web app. On a Mac, open it in Safari and choose **File → Add to Dock**. In Chrome or Edge, use **Install** in the address bar. It then opens in its own window, with its own icon. (Firefox doesn't install web apps on macOS.)

## Run it

Needs Node 22.22.2+ or 24.15+ (the test tools require it; `.nvmrc` pins 24, so `nvm use` gets a recent enough one).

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

## Tests

```bash
npm test             # once
npm run test:watch   # while working
```

CI runs the typecheck, tests and build on every pull request and on main.

## What works

- **Signing in:** through the homeserver's OAuth 2.0 API (Matrix Authentication Service, matrix.org), with password and access-token sign-in as fallbacks; homeserver discovery
- **Encryption:** end-to-end encrypted rooms; verifying this device with another session or the recovery key; setting up encryption and key backup for a new account; restoring message history from backup
- **Room list:** grouped into invites, favorites, people, rooms and low priority, with unread badges and a filter. Right-click a room to favorite it, move it to low priority, mark it read, get notified for mentions only, copy its link or leave it. Drag the edge to resize the sidebar.
- **Timeline:** day dividers, grouping, membership and room changes, scrolling back through history; each person in a 1:1 gets their own color
- **Messages:**
  - Sending text in Markdown, with code blocks and quotes, plus images and files
  - Replies, quoting, editing and deleting your own messages
  - Reactions with any emoji, with search, skin tones and recently used
  - Typing notices and read receipts
- **Images:** a viewer that fits them to the screen, with zoom to actual size and dragging to move around
- **Rooms:** starting a chat or a room, members, room settings, searching messages
- **Notifications:** desktop notifications for new messages
- **Looks:** sanitized rich text, big emoji, authenticated media, five themes, three layouts

## Not yet

See the [open issues](https://github.com/fantashley/aether/issues) and the [roadmap](https://github.com/fantashley/aether/issues/19). Among them:

- Threads (modeled on Slack's)
- Spaces
- Linking to a message
- Seeing a person's details
- Reordering and resizing the room list's sections
- Searching as you type
