// The whole app against a fake host and a fake Plex (test/fakePlex.ts): sign
// in, connect, browse, search, play, and what happens when things fail. Every
// screen and home card is checked against the host's own schemas.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AppHandlers } from '@pivi/sdk/app';
import { resolvedStreamSchema } from '@pivi/sdk/protocol';
import {
	ACCOUNT_TOKEN,
	fakeHost,
	find,
	installFakePlex,
	SERVER_URI,
	textOf,
	until,
	type FakePlex
} from './fakePlex';

process.env.PIVI_STORAGE_DIR = mkdtempSync(join(tmpdir(), 'pivi-plex-'));
const { createPlexApp } = await import('../plexApp');
const auth = await import('../auth');

let plex: FakePlex;
let host: ReturnType<typeof fakeHost>;
let app: AppHandlers & { dispose?: () => void };

function event(eventId: string, value?: string) {
	app.onUiEvent!({ screenId: 'browse', eventId, value });
}

async function signedInApp() {
	await auth.signedIn(ACCOUNT_TOKEN);
	app = createPlexApp(host, { pollIntervalMs: 5, typingDelayMs: 5 });
	await app.onActivate!({ locale: 'en' });
	await until(() => textOf(host.screen).includes('Recently Added'));
}

beforeEach(async () => {
	plex = installFakePlex();
	host = fakeHost();
	await auth.resetForTests();
});

afterEach(() => {
	app?.dispose?.();
	plex.restore();
});

describe('signing in', () => {
	it('shows a code for plex.tv/link, sends the link to the phone and signs in once linked', async () => {
		app = createPlexApp(host, { pollIntervalMs: 5 });
		await app.onActivate!({ locale: 'en' });
		await until(() => textOf(host.screen).includes('Sign in to Plex'));
		expect(host.dashboards.at(-1)).toEqual([]);

		event('signIn');
		await until(() => textOf(host.screen).includes('AB12'));
		expect(textOf(host.screen)).toContain('plex.tv/link');
		expect(host.phoneLinks).toHaveLength(1);
		const link = new URL(host.phoneLinks[0]);
		expect(link.origin).toBe('https://app.plex.tv');
		expect(link.hash).toContain('code=strongcode123');
		expect(link.hash).toContain(`clientID=${auth.clientIdentifier()}`);

		plex.linkPin();
		await until(() => textOf(host.screen).includes('Recently Added'));
		expect(auth.accessToken()).toBe(ACCOUNT_TOKEN);
		expect(auth.savedServerId()).toBeDefined();
		const text = textOf(host.screen);
		expect(text).toContain('Felix');
		expect(text).toContain('Movies');
		expect(text).toContain('TV Shows');
	});

	it('identifies as one device per install, with a stable client id', async () => {
		app = createPlexApp(host, { pollIntervalMs: 5 });
		await app.onActivate!({ locale: 'de-DE' });
		event('signIn');
		await until(() => plex.requests.some((url) => url.pathname === '/api/v2/pins'));
		const id = auth.clientIdentifier();
		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		await auth.signOut();
		expect(auth.clientIdentifier()).toBe(id);
	});

	it('can be cancelled', async () => {
		app = createPlexApp(host, { pollIntervalMs: 5 });
		await app.onActivate!({ locale: 'en' });
		event('signIn');
		await until(() => textOf(host.screen).includes('AB12'));
		event('cancelSignIn');
		await until(() => !textOf(host.screen).includes('AB12'));
		plex.linkPin();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(auth.isSignedIn()).toBe(false);
	});

	it('offers to try again when plex.tv is down, without retrying on its own', async () => {
		plex.accountOffline = true;
		app = createPlexApp(host, { pollIntervalMs: 5 });
		await app.onActivate!({ locale: 'en' });
		event('signIn');
		await until(() => textOf(host.screen).includes("Couldn't start the sign-in"));
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(plex.requests.filter((url) => url.pathname === '/api/v2/pins')).toHaveLength(2);
		plex.accountOffline = false;
		event('signIn');
		await until(() => textOf(host.screen).includes('AB12'));
	});

	it('keeps the account when plex.tv is down at startup', async () => {
		plex.accountOffline = true;
		await auth.signedIn(ACCOUNT_TOKEN);
		app = createPlexApp(host);
		await app.onActivate!({ locale: 'en' });
		await until(() => textOf(host.screen).includes("Couldn't load your servers"));
		expect(auth.isSignedIn()).toBe(true);
		plex.accountOffline = false;
		event('retry');
		await until(() => textOf(host.screen).includes('Recently Added'));
	});

	it('signs out when Plex refuses the stored token', async () => {
		plex.revokeToken();
		await auth.signedIn(ACCOUNT_TOKEN);
		app = createPlexApp(host);
		await app.onActivate!({ locale: 'en' });
		await until(() => textOf(host.screen).includes('sign-in has ended'));
		expect(auth.isSignedIn()).toBe(false);
	});
});

describe('the server connection', () => {
	it('uses the public connection, never the LAN one', async () => {
		await signedInApp();
		const serverRequests = plex.requests.filter((url) => url.hostname.endsWith('.plex.direct'));
		expect(serverRequests.length).toBeGreaterThan(0);
		expect(serverRequests.every((url) => url.origin === new URL(SERVER_URI).origin)).toBe(true);
	});

	it('explains how to make an unreachable server reachable, and retries', async () => {
		plex.serverReachable = false;
		await auth.signedIn(ACCOUNT_TOKEN);
		app = createPlexApp(host);
		await app.onActivate!({ locale: 'en' });
		await until(() => textOf(host.screen).includes("Can't reach Basement"));
		plex.serverReachable = true;
		event('retry');
		await until(() => textOf(host.screen).includes('Recently Added'));
	});
});

describe('browsing', () => {
	beforeEach(signedInApp);

	it('opens a library as a grid of posters', async () => {
		event('nav:library:1');
		await until(() => textOf(host.screen).includes('A–Z') && textOf(host.screen).includes('Big Test Movie'));
		const card = find(host.screen, 'mediaCard', (node) => node.title.startsWith('Big Test Movie'))!;
		expect(card.shape).toBe('poster');
		expect(card.image).toContain('/photo/:/transcode');
		expect(card.onSelect).toBe('open:1');
		const nav = find(host.screen, 'button', (node) => node.onSelect === 'nav:library:1')!;
		expect(nav.selected).toBe(true);
	});

	it('opens a movie page with a play button, and goes back', async () => {
		event('nav:library:1');
		await until(() => textOf(host.screen).includes('Big Test Movie'));
		event('open:1');
		await until(() => find(host.screen, 'hero') !== undefined);
		const hero = find(host.screen, 'hero')!;
		expect(hero.action).toEqual({ type: 'session', sessionId: '1', context: 'plex' });
		expect(textOf(host.screen)).toMatch(/Mark as (un)?watched/);
		event('back');
		await until(() => find(host.screen, 'hero') === undefined);
		expect(textOf(host.screen)).toContain('A–Z');
	});

	it('opens a show with its seasons and plays the next episode', async () => {
		event('nav:library:2');
		await until(() => textOf(host.screen).includes('Test Show'));
		event('open:3');
		await until(() => find(host.screen, 'hero') !== undefined);
		const text = textOf(host.screen);
		expect(text).toContain('Season 1');
		expect(text).toContain('Season 2');
		expect(text).toContain('Episode 1');
		const hero = find(host.screen, 'hero')!;
		expect(hero.action.type).toBe('session');
		event('season:3:8');
		await until(() => find(host.screen, 'button', (node) => node.label === 'Season 2')?.variant === 'solid');
		const episode = find(host.screen, 'mediaCard', (node) => node.meta.startsWith('S2 · E1'));
		expect(episode?.action).toEqual({ type: 'session', sessionId: '9', context: 'plex' });
	});

	it('marks a movie as watched and unwatched', async () => {
		event('nav:library:1');
		await until(() => textOf(host.screen).includes('Big Test Movie'));
		event('open:1');
		await until(() => /Mark as (un)?watched/.test(textOf(host.screen)));
		const toggle = find(host.screen, 'button', (node) => /^(un)?watched:1$/.test(node.onSelect ?? ''))!;
		event(toggle.onSelect!);
		const path = toggle.onSelect === 'watched:1' ? '/:/scrobble' : '/:/unscrobble';
		await until(() => plex.requests.some((url) => url.pathname === path));
		const request = plex.requests.find((url) => url.pathname === path)!;
		expect(request.searchParams.get('key')).toBe('1');
	});

	it('searches as you type and groups the results', async () => {
		event('typing', 'te');
		await until(() => textOf(host.screen).includes('Results for "te"'));
		const text = textOf(host.screen);
		expect(text).toContain('Movies');
		expect(text).toContain('Shows');
		event('search', 'test');
		await until(() => textOf(host.screen).includes('Results for "test"'));
		event('typing', '');
		await until(() => textOf(host.screen).includes('Recent searches'));
		expect(textOf(host.screen)).toContain('test');
	});

	it('puts playable cards on the home screen', async () => {
		await until(() => (host.dashboards.at(-1)?.length ?? 0) > 0);
		const cards = host.dashboards.at(-1)!;
		expect(cards.every((card) => card.action.type === 'session')).toBe(true);
		expect(cards.some((card) => card.title === 'Test Show')).toBe(true);
	});

	it('signs out back to the sign-in card', async () => {
		event('signOut');
		await until(() => textOf(host.screen).includes('Sign in to Plex'));
		expect(auth.isSignedIn()).toBe(false);
		expect(host.dashboards.at(-1)).toEqual([]);
	});
});

describe('playback', () => {
	beforeEach(signedInApp);

	it('plays an MP4 with H.264 and AAC directly', async () => {
		const stream = resolvedStreamSchema.parse(await app.resolveStream!({ sessionId: '1' }));
		expect(stream.videoContainer).toBe('mp4');
		expect(stream.videoUrl.startsWith(`${SERVER_URI}/library/parts/1/`)).toBe(true);
		expect(new URL(stream.videoUrl).searchParams.get('X-Plex-Token')).toBe(ACCOUNT_TOKEN);
		expect(stream.duration).toBe(40);
		expect(stream.qualities).toEqual([720, 480, 360]);
	});

	it('streams an MKV with AC3 audio through the transcoder as HLS', async () => {
		const stream = resolvedStreamSchema.parse(await app.resolveStream!({ sessionId: '2' }));
		expect(stream.videoContainer).toBe('hls');
		const url = new URL(stream.videoUrl);
		expect(url.pathname).toBe('/video/:/transcode/universal/start.m3u8');
		expect(url.searchParams.get('path')).toBe('/library/metadata/2');
		expect(url.searchParams.get('X-Plex-Token')).toBe(ACCOUNT_TOKEN);
		expect(url.searchParams.get('X-Plex-Client-Identifier')).toBe(auth.clientIdentifier());
		const session = url.searchParams.get('session');
		const decision = plex.requests.find((entry) => entry.pathname.endsWith('/decision'))!;
		expect(decision.searchParams.get('session')).toBe(session);
	});

	it('transcodes a direct file down when a lower quality is picked', async () => {
		const stream = await app.resolveStream!({ sessionId: '1', maxHeight: 480 });
		expect(stream.videoContainer).toBe('hls');
		expect(new URL(stream.videoUrl).searchParams.get('videoResolution')).toBe('854x480');
		expect(stream.qualities).toEqual([720, 480, 360]);
	});

	it('marks an episode watched at its end and goes on with the next one', async () => {
		const next = await app.resolveNext!({ sessionId: '5', context: 'plex' });
		expect(next).toEqual({ sessionId: '6' });
		expect(plex.requests.some((url) => url.pathname === '/:/scrobble' && url.searchParams.get('key') === '5')).toBe(true);
	});

	it('reports the position to the server and resumes from it', async () => {
		await app.onPlaybackProgress!({ sessionId: '1', position: 600, duration: 1200, state: 'paused' });
		const timeline = plex.requests.find((url) => url.pathname === '/:/timeline')!;
		expect(timeline.searchParams.get('ratingKey')).toBe('1');
		expect(timeline.searchParams.get('state')).toBe('paused');
		expect(timeline.searchParams.get('time')).toBe('600000');
		expect(timeline.searchParams.get('duration')).toBe('1200000');
		expect((await app.resolveStream!({ sessionId: '1' })).startPosition).toBe(600);
	});

	it('reports an ended video as stopped at its end, and starts it over', async () => {
		await app.onPlaybackProgress!({ sessionId: '1', position: 1195, duration: 1200, state: 'ended' });
		const timeline = plex.requests.filter((url) => url.pathname === '/:/timeline').at(-1)!;
		expect(timeline.searchParams.get('state')).toBe('stopped');
		expect(timeline.searchParams.get('time')).toBe('1200000');
		expect((await app.resolveStream!({ sessionId: '1' })).startPosition).toBeUndefined();
	});

	it('starts unplayed items at the beginning', async () => {
		expect((await app.resolveStream!({ sessionId: '2' })).startPosition).toBeUndefined();
	});

	it('has nothing after a movie', async () => {
		expect(await app.resolveNext!({ sessionId: '1', context: 'plex' })).toEqual({});
	});
});
