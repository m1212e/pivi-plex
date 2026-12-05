import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { appManifestSchema } from '@pivi/sdk/manifest';
import { vcodecOf } from './api';

// The manifest ships as an image label and the host refuses an image whose label
// doesn't validate, so a typo here is an uninstallable app.
describe('the Plex app manifest', () => {
	const manifest = appManifestSchema.parse(
		JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'))
	);

	it('validates against the schema the host uses', () => {
		expect(manifest.id).toBe('plex');
	});

	it('declares what the app actually does', () => {
		expect(manifest.features).toEqual(
			expect.arrayContaining(['dashboard', 'screen', 'playback'])
		);
		expect(manifest.entryScreenId).toBe('browse');
	});

	it('can reach the published servers and the account', () => {
		// plex.tv for the account and PIN flow, *.plex.direct for every
		// published media server, so no rebuild is needed per server.
		expect(manifest.network!.domains).toEqual(
			expect.arrayContaining(['plex.tv', 'app.plex.tv', '*.plex.direct'])
		);
	});
});

describe('vcodecOf', () => {
	it('names the codec the player expects', () => {
		expect(vcodecOf('mp4')).toBe('avc1');
		expect(vcodecOf('av1')).toBe('av01');
	});
});
