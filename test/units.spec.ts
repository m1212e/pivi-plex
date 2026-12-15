// The pure parts: parsing Plex's answers, picking a connection, deciding how
// an item plays, and formatting.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseItem, parseServers, imageUrl, type Connection, type Item, type Server } from '../api';
import { candidates, connect, isPrivateAddress } from '../connections';
import { planStream, qualitiesFor, transcodeParams, playerTitle } from '../stream';
import { formatDuration, progressOf, upNext } from '../views';

const fixture = (name: string) =>
	JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
const itemFrom = (name: string): Item => parseItem(fixture(name).MediaContainer.Metadata[0])!;
const server: Server = { id: 's', name: 'S', baseUrl: 'https://1-2-3-4.abc.plex.direct', token: 'tok' };

const connection = (uri: string, extra: Partial<Connection> = {}): Connection => ({
	uri,
	address: '1.2.3.4',
	port: 443,
	local: false,
	relay: false,
	...extra
});

describe('parsing', () => {
	it('reads a movie with its media, in seconds', () => {
		const movie = itemFrom('movie-1');
		expect(movie).toMatchObject({ key: '1', type: 'movie', duration: 40 });
		expect(movie.media[0]).toMatchObject({ container: 'mp4', videoCodec: 'h264', audioCodec: 'aac', height: 720 });
		expect(movie.media[0].parts[0].key).toBe('/library/parts/1/1797343954/file.mp4');
	});

	it('reads an episode with its show and season', () => {
		const episode = itemFrom('episode-5');
		expect(episode).toMatchObject({ grandparentKey: '3', parentKey: '4', parentIndex: 1, index: 1 });
		expect(playerTitle(episode)).toBe('Test Show · S1 · E1 · Episode 1');
	});

	it('keeps only servers, each with its own token', () => {
		const servers = parseServers(
			[
				{ name: 'Mine', provides: 'server', clientIdentifier: 'a', accessToken: 'own', owned: true, connections: [] },
				{ name: 'Friend', provides: 'server', clientIdentifier: 'b', accessToken: 'shared', owned: false, sourceTitle: 'Anna', connections: [{ uri: 'https://x.plex.direct:443/' }] },
				{ name: 'TV', provides: 'client,player', clientIdentifier: 'c' }
			],
			'account'
		);
		expect(servers.map((entry) => [entry.name, entry.accessToken, entry.sharedBy])).toEqual([
			['Mine', 'own', undefined],
			['Friend', 'shared', 'Anna']
		]);
		expect(servers[1].connections[0].uri).toBe('https://x.plex.direct:443');
	});

	it('scales images with the server, the token in the URL', () => {
		const url = new URL(imageUrl(server, '/library/metadata/1/thumb/9', { width: 300, height: 450 }));
		expect(url.pathname).toBe('/photo/:/transcode');
		expect(url.searchParams.get('url')).toBe('/library/metadata/1/thumb/9');
		expect(url.searchParams.get('X-Plex-Token')).toBe('tok');
		expect(imageUrl(server, undefined, { width: 1, height: 1 })).toBe('');
	});
});

describe('connections', () => {
	it('prefers public port 443, then other ports, then relays, and drops the LAN', () => {
		const list = candidates([
			connection('https://192-168-1-2.abc.plex.direct:32400', { address: '192.168.1.2', local: true }),
			connection('https://5-6-7-8.abc.plex.direct:8443', { relay: true, address: '5.6.7.8' }),
			connection('https://1-2-3-4.abc.plex.direct:32400'),
			connection('https://1-2-3-4.abc.plex.direct:443'),
			connection('http://1-2-3-4.abc.plex.direct:443'),
			connection('https://plex.example.com:443')
		]);
		expect(list.map((entry) => entry.uri)).toEqual([
			'https://1-2-3-4.abc.plex.direct:443',
			'https://1-2-3-4.abc.plex.direct:32400',
			'https://5-6-7-8.abc.plex.direct:8443'
		]);
	});

	it('knows private addresses', () => {
		for (const address of ['10.0.0.1', '172.20.1.1', '192.168.0.4', '127.0.0.1', '100.64.0.1', 'fd00::1', 'fe80::1'])
			expect(isPrivateAddress(address)).toBe(true);
		for (const address of ['8.8.8.8', '172.32.0.1', '2001:db8::1']) expect(isPrivateAddress(address)).toBe(false);
	});

	it('takes the best connection that answers', async () => {
		const resource = {
			id: 'a',
			name: 'A',
			accessToken: 't',
			owned: true,
			connections: [connection('https://1-2-3-4.abc.plex.direct:443'), connection('https://1-2-3-4.abc.plex.direct:32400')]
		};
		const server = await connect(resource, async (uri) => uri.endsWith(':32400'));
		expect(server?.baseUrl).toBe('https://1-2-3-4.abc.plex.direct:32400');
		expect(await connect(resource, async () => false)).toBeUndefined();
	});
});

describe('stream planning', () => {
	it('plays MP4/H.264/AAC directly and offers qualities', () => {
		const movie = itemFrom('movie-1');
		expect(planStream(movie).kind).toBe('direct');
		expect(planStream(movie, { maxHeight: 1080 }).kind).toBe('direct');
		expect(qualitiesFor(movie)).toEqual([720, 480, 360]);
	});

	it('transcodes MKV with AC3, and a burned-in subtitle the viewer selected', () => {
		const film = itemFrom('movie-2');
		const plan = planStream(film);
		expect(plan).toMatchObject({ kind: 'hls', tiers: false });
		const movie = itemFrom('movie-1');
		movie.media[0].parts[0].streams.push({ id: 99, streamType: 3, codec: 'srt', selected: true });
		const burned = planStream(movie);
		expect(burned).toMatchObject({ kind: 'hls', burnSubtitle: 99 });
		if (burned.kind === 'hls') expect(transcodeParams(movie, burned, 's')).toMatchObject({ subtitles: 'burn', subtitleStreamID: 99 });
	});

	it('only plays other codecs directly where the device decodes them', () => {
		const movie = itemFrom('movie-1');
		movie.media[0].videoCodec = 'hevc';
		expect(planStream(movie).kind).toBe('hls');
		expect(planStream(movie, { codecs: ['hevc', 'h264'] }).kind).toBe('direct');
	});

	it('caps the transcoder below the source', () => {
		const movie = itemFrom('movie-1');
		const plan = planStream(movie, { maxHeight: 480 });
		expect(plan).toMatchObject({ kind: 'hls', maxHeight: 480, tiers: true });
		if (plan.kind === 'hls') {
			expect(transcodeParams(movie, plan, 'sess')).toMatchObject({
				path: '/library/metadata/1',
				videoResolution: '854x480',
				maxVideoBitrate: 1500,
				session: 'sess',
				subtitles: 'none'
			});
		}
	});

	it('picks the version that fits the cap', () => {
		const movie = itemFrom('movie-1');
		const small = structuredClone(movie.media[0]);
		small.height = 480;
		movie.media.push(small);
		expect(planStream(movie, { maxHeight: 480 })).toMatchObject({ kind: 'direct', mediaIndex: 1 });
		expect(planStream(movie)).toMatchObject({ kind: 'direct', mediaIndex: 0 });
	});
});

describe('formatting', () => {
	it('formats durations', () => {
		expect(formatDuration(42 * 60)).toBe('42 min');
		expect(formatDuration(112 * 60)).toBe('1 h 52 min');
		expect(formatDuration(120 * 60)).toBe('2 h');
		expect(formatDuration(undefined)).toBe('');
	});

	it('measures progress', () => {
		const movie = itemFrom('movie-1');
		expect(progressOf(movie)).toBeUndefined();
		expect(progressOf({ ...movie, viewOffset: 10 })).toBe(0.25);
		expect(progressOf({ ...movie, viewCount: 1 })).toBe(1);
	});

	it('finds the episode to continue with', () => {
		const episodes = fixture('show-3-episodes').MediaContainer.Metadata.map(parseItem) as Item[];
		// The fixture's first episode is watched.
		expect(upNext(episodes)?.key).toBe('6');
		episodes[1].viewCount = 1;
		expect(upNext(episodes)?.key).toBe('7');
		// One that was started comes first.
		episodes[3].viewOffset = 5;
		expect(upNext(episodes)?.key).toBe('9');
	});
});
