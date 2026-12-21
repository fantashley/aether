# Aether

A Matrix chat client with a focus on looks: five theme presets (Aether, Daylight, Moss, Rosewater, Graphite) and three message layouts (Bubbles, Cards, Compact), all switchable from **Appearance** in the bottom-left corner.

Built with React, TypeScript, Vite and [matrix-js-sdk](https://github.com/matrix-org/matrix-js-sdk). A Tauri desktop wrapper is planned.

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

- Browser sign-in through the homeserver's OAuth 2.0 API (Matrix Authentication Service, matrix.org), with password and access-token sign-in as fallbacks; homeserver discovery
- Room list grouped into invites, favourites, people, rooms and low priority, with unread badges and a filter
- Timeline with day dividers, grouping, membership and room changes, scrolling back through history
- Sending text, images and files; replies, reactions, deleting your own messages; typing notices and read receipts
- Sanitised rich text, big emoji, authenticated media

## Not yet

- End-to-end encryption: encrypted rooms show placeholders and the composer is disabled
- Editing, threads, spaces, notifications, the Tauri app
