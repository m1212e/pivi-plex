# Plex, a pivi app

This is an app for pivi, a TV box. It is a small program that the pivi host runs in a sandbox and
talks to over JSON-RPC on stdin/stdout. It sends data (home cards, screens as a tree of nodes)
and answers requests (resolve a stream). The host renders everything.

**Read `node_modules/@pivi/sdk/skills/pivi-app/SKILL.md` first.** It is the guide to building a
pivi app, and `node_modules/@pivi/sdk/skills/pivi-app/references/protocol.md` is the exact
protocol. The comments in `node_modules/@pivi/sdk/src/*.ts` are the specification of every field.

## Files

- `manifest.json`: what the app is, which features it implements, and which hosts it may reach
  (`network.domains`): `plex.tv`/`app.plex.tv` for the account and PIN flow, `*.plex.direct`
  for every published media server.
- `main.ts`: connects the app to pivi with `defineApp`: the sign-in, servers, libraries, show
  and search screens and the home cards.
- `api.ts`: Plex's account API (`plex.tv/api/v2`, the documented app authentication: a PIN the
  person enters at app.plex.tv/link) and the media server's API (sections, items, children,
  the direct stream of a part).
- `auth.ts`: the access token and the picked server, the only things kept in `/storage`.

## What is implemented

Sign-in with the PIN flow, the account's servers (pick one when there is more than one),
a library's content, a show page with its seasons' episodes, search, and playback of any
episode or movie via its direct stream (no transcoding: the host's player decodes it).

Not implemented: multiple libraries on the dashboard, watch progress, the next-up row.

## Commands

- `bun install`
- `bun run dev`: run the app against a fake pivi host. Try `status`, `dashboard`, `screen main`,
  `stream <id>`, `domains`, `problems`. `bun run dev -- --exec "domains"` runs commands once
  and exits non-zero when the host would reject something.
- `bun run validate`: static checks. `bun test`, `bun run typecheck`.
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
