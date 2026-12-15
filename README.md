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

Sign in on the TV with the code shown at `plex.tv/link`, or with the link sent to your phone.

pivi can only reach a Plex server over the internet on port 443: in Plex, open Settings, Remote
Access, turn it on and set the public port manually to 443. LAN connections are not used, since
pivi's sandbox doesn't allow apps into the local network.

What plays: MP4 files with H.264 and AAC play directly; everything else (MKV, HEVC, AC3/DTS, a
selected subtitle) is converted by the server's transcoder. See `AGENTS.md` for the details.

The image is described by `Containerfile`: your `main.ts`, bundled with tsdown into one
file, on Node, for linux/amd64 and linux/arm64.
