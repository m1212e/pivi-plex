# Plex, a pivi app

This is an app for pivi, a TV box. It is a small program that the pivi host runs in a sandbox and
talks to over JSON-RPC on stdin/stdout. It sends data (home cards, screens as a tree of nodes)
and answers requests (resolve a stream). The host renders everything.

**Read `node_modules/@pivi/sdk/skills/pivi-app/SKILL.md` first.** It is the guide to building a
pivi app, and `node_modules/@pivi/sdk/skills/pivi-app/references/protocol.md` is the exact
protocol. The comments in `node_modules/@pivi/sdk/src/*.ts` are the specification of every field.

## Files

- `manifest.json`: what the app is, which features it implements, and which hosts it may reach
  (`network.domains`): `plex.tv`/`app.plex.tv` for the account and the sign-in, `*.plex.direct`
  for every published media server.
- `main.ts`: connects the app to pivi with `defineApp`. Nothing else.
- `plexApp.ts`: the app's state and behavior: sign-in, servers, loading, navigation, events,
  `resolveStream` and `resolveNext`. Takes a host object, so tests drive it with a fake one.
- `views.ts`: every screen and home card as pure functions of the state (`Model`).
- `api.ts`: Plex's account API (`plex.tv/api/v2`: PINs, the user, the servers with their own
  tokens) and the media server's API (libraries, items, hubs, search, watched state, images,
  the transcoder's decision). No protocol code.
- `connections.ts`: which of a server's connections to use (see "Reaching the server").
- `stream.ts`: whether an item plays directly or through the transcoder, and the stream for it.
- `auth.ts`: the account token, the picked server and the install's client id, the only things
  kept in `/storage`. `recentSearches.ts`: the last searches.
- `fixtures/`: responses recorded from a real Plex Media Server, used by the tests.
- `test/`: `fakePlex.ts` (fake plex.tv, fake server, fake host that checks every message
  against the host's schemas), `plexApp.spec.ts` (the whole app), `units.spec.ts`,
  `live.spec.ts` (only with a real server, see below).

## What is implemented

- Sign-in with Plex's PIN flow: a 4-character code for plex.tv/link on the TV, and a strong PIN
  in the link sent to the phone (app.plex.tv/auth). Whichever gets linked signs in. Codes renew
  when they expire. A token Plex refuses signs the profile out with a note.
- The account's servers, owned and shared (each with its own access token), a picker when there
  is more than one, the choice remembered.
- Home: the server's own rows (continue watching, on deck, recently added). Libraries: movie and
  TV libraries in the sidebar, a poster grid with infinite scroll, sort (A–Z, recently added,
  newest) and an unwatched filter. Movie page (hero, watched toggle, genres, director, cast).
  Show page (up next, seasons, episodes with progress, mark a season watched). Search as you
  type, grouped into movies, shows and episodes, with recent searches.
- Home cards: what the account is watching (resume cards with progress), then the newest
  movies and episodes. Only playable items, since a card can't open a page of the app.
- Playback: MP4/WebM files the TV decodes (H.264, or HEVC/VP9/AV1 where the player says it
  decodes them; AAC/MP3/Opus/FLAC audio) play directly, with quality tiers that switch to the
  transcoder below the source. Everything else (MKV, AC3/DTS, HEVC on a device without it, a
  subtitle the viewer selected in Plex) goes through the universal transcoder as HLS, which
  copies the video when it can. External WebVTT subtitles are offered to the player.
- At the end of a video (`resolveNext`) it is marked watched, and an episode goes on with the
  next one of the show.
- Resume and progress: `resolveStream` answers with `startPosition` from the item's viewOffset
  (or the last position the player reported in this run, which the server may not have yet).
  `onPlaybackProgress` sends the player's position to the server's `/:/timeline` (playing,
  paused, stopped; an `ended` is a stop at the full duration), so continue watching and other
  Plex clients stay in step, and Plex marks an item watched past 90%. Nothing is stored locally.
  `progress.ts` decides when a position is worth resuming.

SRT subtitles can't be offered as tracks (the host takes WebVTT only); a selected one
is burned in instead.

## Reaching the server

pivi's sandbox lets an app reach ports 80/443 on public addresses only, and the host fetches
streams and images from public addresses only. So the app uses a server's public connection on
port 443 (Plex: Settings, Remote Access, public port set manually to 443), then other public
ones; LAN connections are never used. When nothing answers, the screen explains this.

The transcoder's playlist URL carries the token and the X-Plex-* identity as query parameters,
since the host fetches it without the app's headers.

## Commands

- `bun install`
- `bun run dev`: run the app against a fake pivi host. Try `status`, `dashboard`, `screen browse`,
  `stream <ratingKey>`, `domains`, `problems`. `bun run dev -- --exec "domains"` runs commands once
  and exits non-zero when the host would reject something.
- `bun run validate`: static checks. `bun test`, `bun run typecheck`.
- Against a real server: start one with
  `docker run -d --network host -v <media>:/data plexinc/pms-docker`, add libraries, then
  `PLEX_LIVE_URL=http://127.0.0.1:32400 bun test` runs the app tests against it (an unclaimed
  server answers local requests without a token).
- `bun run image`: bundle the app and build its image from `Containerfile` with buildah (or podman).
- `bun run publish -- <registry>/<repository>`: build and push to any OCI registry, tagged with
  the manifest version and `latest`. Credentials: `PIVI_REGISTRY_USERNAME` and
  `PIVI_REGISTRY_PASSWORD`, or `docker login`.

## Tools for agents

`pivi-app mcp` serves the dev harness as MCP tools (validate, start, status, screen, event,
stream, domains, problems, logs, build), registered for Claude Code in `.mcp.json`.
`bun run dev -- --preview` also shows the screens in a browser.

## Rules

- The app is bundled into one file with tsdown and runs on Node (`Containerfile`), and
  `bun run dev` runs that same bundle on Node. Use web standards and `node:` built-ins: no
  `Bun.*`, no `Deno.*`. Bun is the package manager and test runner, not an API.
- Never write to stdout: it is the protocol channel. Use `app.log` or `console.error`.
- Declare a feature for every handler you add, and add every contacted host to `network.domains`.
- Run `bun run dev` and check `problems` and `domains` after every change that touches the network
  or what the app publishes.
