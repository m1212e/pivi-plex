// Only with PLEX_LIVE_URL (a real Plex Media Server, e.g. the plexinc/pms-docker
// image on http://127.0.0.1:32400): every stream the app hands the player is
// actually served by the server, the transcoder's playlists included.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ACCOUNT_TOKEN, fakeHost, installFakePlex, until } from './fakePlex';

process.env.PIVI_STORAGE_DIR = mkdtempSync(join(tmpdir(), 'pivi-plex-'));
const { createPlexApp } = await import('../plexApp');
const auth = await import('../auth');

it.skipIf(!process.env.PLEX_LIVE_URL)('every resolved stream is served by the real server', async () => {
	const plex = installFakePlex();
	await auth.signedIn(ACCOUNT_TOKEN);
	const app = createPlexApp(fakeHost());
	try {
		await app.onActivate!({ locale: 'en' });
		await until(() => plex.requests.some((url) => url.pathname === '/hubs'));
		for (const sessionId of ['1', '2', '5']) {
			for (const maxHeight of [undefined, 480]) {
				const stream = await app.resolveStream!({ sessionId, maxHeight });
				const response = await fetch(stream.videoUrl, { headers: { range: 'bytes=0-1023' } });
				expect(response.status).toBeLessThan(300);
				const type = response.headers.get('content-type') ?? '';
				if (stream.videoContainer === 'hls') {
					expect(type).toContain('mpegurl');
					expect(await response.text()).toContain('#EXT-X-STREAM-INF');
				} else {
					expect(type).toContain('video/mp4');
					await response.body?.cancel();
				}
			}
		}
	} finally {
		app.dispose();
		plex.restore();
	}
});
