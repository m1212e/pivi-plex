# Plex

Browse and watch your Plex media server on the TV. An app for
[pivi](https://github.com/m1212e/pivi).

```sh
bun install
bun run dev        # run against a fake pivi host, type "help" for commands
bun run validate   # static checks
bun test
bun run image      # bundle the app and build its image with buildah (or podman)
```

See `AGENTS.md` for what each file does.

Install the published image in pivi with `ghcr.io/m1212e/pivi-plex`. A version tag (`v*`)
publishes it from CI (`.github/workflows/publish.yml`). To install your own build, publish
it to any OCI registry and enter the printed reference on pivi's Apps page:

```sh
bun run publish -- ghcr.io/<you>/pivi-plex
```

Sign in on the TV with the code shown, at `app.plex.tv/link`. The app reaches any published
server the account can, over `*.plex.direct`.

The image is described by `Containerfile`: your `main.ts`, bundled with tsdown into one
file, on Node, for linux/amd64 and linux/arm64.
