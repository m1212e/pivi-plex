// The Plex APIs, with no protocol code in here so it can be unit tested:
//
// - the account API (plex.tv/api/v2): the documented app sign-in, a PIN the
//   person links to their account, then the servers ("resources") the
//   account can reach, each with its own access token and connections;
// - the media server API: libraries, items, home hubs, search, watched state
//   and the universal transcoder.
//
// Every published server answers on *.plex.direct, which the manifest allows,
// so the app reaches any server without being rebuilt for it.
import manifest from './manifest.json';

const ACCOUNT_BASE = 'https://plex.tv/api/v2';
const PRODUCT = 'pivi';
// Plex picks the transcoding profile from the platform. Chrome's is the one
// for a browser player like pivi's: H.264 video and AAC/MP3 audio in HLS.
const PLATFORM = 'Chrome';
const REQUEST_TIMEOUT_MS = 15_000;

/** A failed Plex request. `status` is the HTTP status, absent for a network error. */
export class PlexError extends Error {
	constructor(
		message: string,
		readonly status?: number
	) {
		super(message);
	}

	/** The token was refused: signed out elsewhere, or access to the server was revoked. */
	get unauthorized(): boolean {
		return this.status === 401;
	}
}

// --- client identity --------------------------------------------------------

type ClientInfo = { clientId: string; language: string };
const client: ClientInfo = { clientId: 'pivi', language: 'en' };

/** Who the app is to Plex: a per-install id (devices are listed by it) and the language for metadata. */
export function configureClient(next: Partial<ClientInfo>) {
	Object.assign(client, next);
}

export function clientId(): string {
	return client.clientId;
}

/** The X-Plex-* identity, as headers for the app's own requests or query params for URLs the host fetches. */
export function identity(token?: string): Record<string, string> {
	return {
		'X-Plex-Client-Identifier': client.clientId,
		'X-Plex-Product': PRODUCT,
		'X-Plex-Version': manifest.version,
		'X-Plex-Platform': PLATFORM,
		'X-Plex-Device': PRODUCT,
		'X-Plex-Device-Name': PRODUCT,
		'X-Plex-Language': client.language,
		...(token ? { 'X-Plex-Token': token } : {})
	};
}

type RequestOptions = { token?: string; method?: string; timeoutMs?: number };

async function send(url: string, options: RequestOptions = {}): Promise<Response> {
	let response: Response;
	try {
		response = await fetch(url, {
			method: options.method ?? 'GET',
			headers: { accept: 'application/json', ...identity(options.token) },
			signal: AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)
		});
	} catch (err) {
		throw new PlexError(`Couldn't reach ${new URL(url).hostname}: ${describe(err)}`);
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => {});
		throw new PlexError(`Plex answered ${response.status}`, response.status);
	}
	return response;
}

async function requestJson<T>(url: string, options?: RequestOptions): Promise<T> {
	const response = await send(url, options);
	try {
		return (await response.json()) as T;
	} catch {
		throw new PlexError('Plex sent something that is not JSON');
	}
}

function describe(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

// --- sign-in (the PIN flow) ---------------------------------------------------

export type Pin = { id: number; code: string; expiresAt: number };

/**
 * A sign-in PIN. A short one (4 characters) is typed in at plex.tv/link, a
 * strong one is carried in the link the phone opens (authUrl).
 */
export async function createPin(strong: boolean): Promise<Pin> {
	const body = await requestJson<{ id?: number; code?: string; expiresIn?: number; expiresAt?: string }>(
		`${ACCOUNT_BASE}/pins?strong=${strong}`,
		{ method: 'POST' }
	);
	if (!body?.id || !body.code) throw new PlexError('Plex gave no sign-in code');
	const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : NaN;
	return {
		id: body.id,
		code: body.code,
		expiresAt: Number.isFinite(expiresAt) ? expiresAt : Date.now() + (body.expiresIn ?? 900) * 1000
	};
}

/** The account token once the person linked the PIN, undefined while they haven't yet. */
export async function checkPin(pin: Pin): Promise<string | undefined> {
	const body = await requestJson<{ authToken?: string | null }>(
		`${ACCOUNT_BASE}/pins/${pin.id}?code=${encodeURIComponent(pin.code)}`
	);
	return body.authToken || undefined;
}

/** The page that links a strong PIN in one tap, for the phone. */
export function authUrl(pin: Pin): string {
	const params = new URLSearchParams({
		clientID: client.clientId,
		code: pin.code,
		'context[device][product]': PRODUCT
	});
	return `https://app.plex.tv/auth#?${params}`;
}

// --- account ---------------------------------------------------------------------

export type Account = { name: string };

export async function fetchAccount(token: string): Promise<Account> {
	const body = await requestJson<{ username?: string; title?: string; friendlyName?: string }>(
		`${ACCOUNT_BASE}/user`,
		{ token }
	);
	return { name: body.friendlyName || body.title || body.username || 'Plex' };
}

// --- servers ----------------------------------------------------------------------

export type Connection = {
	uri: string;
	address: string;
	port: number;
	local: boolean;
	relay: boolean;
};

export type ServerResource = {
	id: string;
	name: string;
	// Every server has its own token: the account's own for owned servers,
	// a separate one for servers shared with the account.
	accessToken: string;
	owned: boolean;
	// Who shared it, for servers the account doesn't own.
	sharedBy?: string;
	connections: Connection[];
};

type RawResource = {
	name?: string;
	provides?: string;
	clientIdentifier?: string;
	accessToken?: string;
	owned?: boolean;
	sourceTitle?: string;
	connections?: Partial<Connection & { protocol: string }>[];
};

export async function fetchServers(token: string): Promise<ServerResource[]> {
	const body = await requestJson<RawResource[] | { resources?: RawResource[] }>(
		`${ACCOUNT_BASE}/resources?includeHttps=1&includeRelay=1&includeIPv6=1`,
		{ token }
	);
	return parseServers(Array.isArray(body) ? body : (body.resources ?? []), token);
}

/** The servers among an account's resources (players and other devices are left out). */
export function parseServers(resources: RawResource[], accountToken: string): ServerResource[] {
	return resources
		.filter((resource) => (resource.provides ?? '').split(',').includes('server'))
		.filter((resource) => resource.clientIdentifier)
		.map((resource) => ({
			id: resource.clientIdentifier!,
			name: resource.name || 'Plex Media Server',
			accessToken: resource.accessToken || accountToken,
			owned: resource.owned !== false,
			sharedBy: resource.owned === false ? resource.sourceTitle || undefined : undefined,
			connections: (resource.connections ?? []).flatMap((entry) =>
				entry.uri
					? [
							{
								uri: entry.uri.replace(/\/$/, ''),
								address: entry.address ?? '',
								port: entry.port ?? 0,
								local: !!entry.local,
								relay: !!entry.relay
							}
						]
					: []
			)
		}));
}

/** A server as the app talks to it: the connection that answered, and its token. */
export type Server = { id: string; name: string; baseUrl: string; token: string };

/** Asks a connection whether the server answers on it. */
export async function probe(baseUrl: string, token: string, timeoutMs = 5000): Promise<boolean> {
	try {
		await send(`${baseUrl}/identity`, { token, timeoutMs });
		return true;
	} catch {
		return false;
	}
}

// --- items ------------------------------------------------------------------------

export type Stream = {
	id: number;
	// 1 video, 2 audio, 3 subtitles.
	streamType: number;
	codec: string;
	// Set for external subtitle files, which the server serves as they are.
	key?: string;
	format?: string;
	languageTag?: string;
	displayTitle?: string;
	selected?: boolean;
	forced?: boolean;
};

export type Part = { id: number; key: string; container?: string; streams: Stream[] };

export type Media = {
	container?: string;
	videoCodec?: string;
	audioCodec?: string;
	height?: number;
	width?: number;
	bitrate?: number;
	parts: Part[];
};

/** A movie, show, season or episode, with the fields the app shows or plays. */
export type Item = {
	key: string;
	type: string;
	title: string;
	summary?: string;
	year?: number;
	thumb?: string;
	art?: string;
	contentRating?: string;
	// Seconds, like everything pivi measures.
	duration?: number;
	viewOffset?: number;
	viewCount?: number;
	// Seasons and shows: episodes in total and watched.
	leafCount?: number;
	viewedLeafCount?: number;
	childCount?: number;
	// An episode's show and season, or a season's show.
	parentKey?: string;
	parentTitle?: string;
	parentIndex?: number;
	parentThumb?: string;
	grandparentKey?: string;
	grandparentTitle?: string;
	grandparentThumb?: string;
	grandparentArt?: string;
	index?: number;
	genres: string[];
	directors: string[];
	cast: string[];
	media: Media[];
};

type RawTag = { tag?: string };
type RawStream = Partial<Stream> & { id?: number };
type RawPart = { id?: number; key?: string; container?: string; Stream?: RawStream[] };
type RawMedia = Omit<Partial<Media>, 'parts' | 'height'> & { height?: number | string; Part?: RawPart[] };
type RawItem = {
	ratingKey?: string | number;
	key?: string;
	type?: string;
	title?: string;
	summary?: string;
	year?: number;
	thumb?: string;
	art?: string;
	contentRating?: string;
	duration?: number;
	viewOffset?: number;
	viewCount?: number;
	leafCount?: number;
	viewedLeafCount?: number;
	childCount?: number;
	parentRatingKey?: string | number;
	parentTitle?: string;
	parentIndex?: number;
	parentThumb?: string;
	grandparentRatingKey?: string | number;
	grandparentTitle?: string;
	grandparentThumb?: string;
	grandparentArt?: string;
	index?: number;
	Genre?: RawTag[];
	Director?: RawTag[];
	Role?: RawTag[];
	Media?: RawMedia[];
};

const seconds = (ms: number | undefined) => (typeof ms === 'number' ? Math.round(ms / 1000) : undefined);
const tags = (list: RawTag[] | undefined) => (list ?? []).flatMap((entry) => (entry.tag ? [entry.tag] : []));
const str = (value: string | number | undefined) => (value === undefined ? undefined : String(value));

export function parseItem(raw: RawItem): Item | undefined {
	const key = str(raw.ratingKey);
	if (!key || !raw.type) return undefined;
	return {
		key,
		type: raw.type,
		title: raw.title || '',
		summary: raw.summary || undefined,
		year: raw.year,
		thumb: raw.thumb || undefined,
		art: raw.art || undefined,
		contentRating: raw.contentRating || undefined,
		duration: seconds(raw.duration),
		viewOffset: seconds(raw.viewOffset),
		viewCount: raw.viewCount,
		leafCount: raw.leafCount,
		viewedLeafCount: raw.viewedLeafCount,
		childCount: raw.childCount,
		parentKey: str(raw.parentRatingKey),
		parentTitle: raw.parentTitle,
		parentIndex: raw.parentIndex,
		parentThumb: raw.parentThumb || undefined,
		grandparentKey: str(raw.grandparentRatingKey),
		grandparentTitle: raw.grandparentTitle,
		grandparentThumb: raw.grandparentThumb || undefined,
		grandparentArt: raw.grandparentArt || undefined,
		index: raw.index,
		genres: tags(raw.Genre),
		directors: tags(raw.Director),
		cast: tags(raw.Role),
		media: (raw.Media ?? []).map(parseMedia)
	};
}

function parseMedia(raw: RawMedia): Media {
	const height = Number(raw.height);
	return {
		container: raw.container,
		videoCodec: raw.videoCodec,
		audioCodec: raw.audioCodec,
		height: Number.isFinite(height) && height > 0 ? height : undefined,
		width: raw.width,
		bitrate: raw.bitrate,
		parts: (raw.Part ?? []).flatMap((part) =>
			part.key && part.id !== undefined
				? [
						{
							id: part.id,
							key: part.key,
							container: part.container,
							streams: (part.Stream ?? []).flatMap((stream) =>
								stream.id !== undefined && stream.streamType !== undefined
									? [
											{
												id: stream.id,
												streamType: stream.streamType,
												codec: stream.codec ?? '',
												key: stream.key,
												format: stream.format,
												languageTag: stream.languageTag,
												displayTitle: stream.displayTitle,
												selected: stream.selected,
												forced: stream.forced
											}
										]
									: []
							)
						}
					]
				: []
		)
	};
}

type RawContainer = {
	MediaContainer?: {
		size?: number;
		totalSize?: number;
		Metadata?: RawItem[];
		Directory?: (RawItem & { key?: string; title?: string; type?: string })[];
		Hub?: RawHub[];
	};
};

function items(body: RawContainer): Item[] {
	return (body.MediaContainer?.Metadata ?? []).flatMap((raw) => parseItem(raw) ?? []);
}

function serverUrl(server: Server, path: string, params: Record<string, string | number> = {}): string {
	const query = new URLSearchParams(
		Object.entries(params).map(([name, value]) => [name, String(value)])
	).toString();
	return `${server.baseUrl}${path}${query ? (path.includes('?') ? '&' : '?') + query : ''}`;
}

function getFrom<T = RawContainer>(server: Server, path: string, params?: Record<string, string | number>) {
	return requestJson<T>(serverUrl(server, path, params), { token: server.token });
}

// --- libraries ------------------------------------------------------------------

export type Library = { key: string; title: string; type: 'movie' | 'show' };

/** The server's movie and TV libraries. Music and photo libraries have nothing pivi can play. */
export async function fetchLibraries(server: Server): Promise<Library[]> {
	const body = await getFrom(server, '/library/sections');
	return (body.MediaContainer?.Directory ?? []).flatMap((entry) =>
		entry.key && (entry.type === 'movie' || entry.type === 'show')
			? [{ key: String(entry.key), title: entry.title || '', type: entry.type }]
			: []
	);
}

export type LibrarySort = 'title' | 'added' | 'released';
const SORTS: Record<LibrarySort, string> = {
	title: 'titleSort',
	added: 'addedAt:desc',
	released: 'originallyAvailableAt:desc'
};

export type Page = { items: Item[]; total: number };

/** One page of a library, sorted and optionally only what hasn't been watched. */
export async function fetchLibraryPage(
	server: Server,
	library: string,
	options: { start: number; size: number; sort: LibrarySort; unwatched: boolean }
): Promise<Page> {
	const body = await getFrom(server, `/library/sections/${encodeURIComponent(library)}/all`, {
		sort: SORTS[options.sort],
		...(options.unwatched ? { unwatched: 1 } : {}),
		'X-Plex-Container-Start': options.start,
		'X-Plex-Container-Size': options.size
	});
	const list = items(body);
	const total = body.MediaContainer?.totalSize ?? options.start + list.length;
	return { items: list, total };
}

/** An item with everything about it: media, streams, genres, cast. */
export async function fetchItem(server: Server, key: string): Promise<Item> {
	const body = await getFrom(server, `/library/metadata/${encodeURIComponent(key)}`);
	const [item] = items(body);
	if (!item) throw new PlexError('This item no longer exists', 404);
	return item;
}

/** A show's seasons or a season's episodes. */
export async function fetchChildren(server: Server, key: string): Promise<Item[]> {
	return items(await getFrom(server, `/library/metadata/${encodeURIComponent(key)}/children`));
}

/** Every episode of a show, in order. */
export async function fetchEpisodes(server: Server, showKey: string): Promise<Item[]> {
	return items(await getFrom(server, `/library/metadata/${encodeURIComponent(showKey)}/allLeaves`));
}

// --- home -----------------------------------------------------------------------

export type Hub = { id: string; title: string; items: Item[] };
type RawHub = { hubIdentifier?: string; title?: string; type?: string; Metadata?: RawItem[] };

const VIDEO_TYPES = new Set(['movie', 'show', 'season', 'episode', 'clip']);

function parseHubs(body: RawContainer): Hub[] {
	return (body.MediaContainer?.Hub ?? []).flatMap((hub) => {
		const list = (hub.Metadata ?? [])
			.flatMap((raw) => parseItem(raw) ?? [])
			.filter((item) => VIDEO_TYPES.has(item.type));
		return hub.hubIdentifier && list.length
			? [{ id: hub.hubIdentifier, title: hub.title || '', items: list }]
			: [];
	});
}

/** The server's home rows (continue watching, on deck, recently added), video ones only. */
export async function fetchHomeHubs(server: Server): Promise<Hub[]> {
	return parseHubs(await getFrom(server, '/hubs', { count: 20 }));
}

/**
 * What the account is in the middle of: started movies and episodes and the next
 * episode of shows being watched. Older servers lack the combined hub, so they
 * fall back to On Deck.
 */
export async function fetchContinueWatching(server: Server): Promise<Item[]> {
	try {
		const [hub] = parseHubs(await getFrom(server, '/hubs/continueWatching', { count: 20 }));
		if (hub) return hub.items;
	} catch (err) {
		if (err instanceof PlexError && err.unauthorized) throw err;
	}
	return items(await getFrom(server, '/library/onDeck'));
}

// --- search -----------------------------------------------------------------------

export async function search(server: Server, query: string): Promise<Item[]> {
	const body = await getFrom(server, '/hubs/search', {
		query,
		limit: 30,
		includeCollections: 0
	});
	return parseHubs(body)
		.flatMap((hub) => hub.items)
		.filter((item) => item.type === 'movie' || item.type === 'show' || item.type === 'episode');
}

// --- watched state --------------------------------------------------------------

export async function setWatched(server: Server, key: string, watched: boolean): Promise<void> {
	await send(
		serverUrl(server, watched ? '/:/scrobble' : '/:/unscrobble', {
			key,
			identifier: 'com.plexapp.plugins.library'
		}),
		{ token: server.token }
	);
}

// --- watch progress ---------------------------------------------------------------

export type TimelineState = 'playing' | 'paused' | 'stopped';

/**
 * Tells the server where playback is, the way Plex's own players do: it keeps
 * the item's viewOffset (continue watching), shows the session on the
 * dashboard, and marks the item watched once a stop comes past 90%.
 */
export async function reportTimeline(
	server: Server,
	key: string,
	state: TimelineState,
	positionSeconds: number,
	durationSeconds: number
): Promise<void> {
	await send(
		serverUrl(server, '/:/timeline', {
			ratingKey: key,
			key: `/library/metadata/${key}`,
			state,
			time: Math.round(positionSeconds * 1000),
			duration: Math.round(durationSeconds * 1000),
			identifier: 'com.plexapp.plugins.library'
		}),
		{ token: server.token }
	);
}

// --- images -----------------------------------------------------------------------

export type ImageSize = { width: number; height: number };
export const POSTER: ImageSize = { width: 300, height: 450 };
export const THUMB: ImageSize = { width: 480, height: 270 };
export const BACKDROP: ImageSize = { width: 1280, height: 720 };

/**
 * An image scaled down by the server's photo transcoder, so the TV doesn't
 * download full-size artwork for a card. The token rides in the URL since the
 * host fetches images without the app's headers.
 */
export function imageUrl(server: Server, path: string | undefined, size: ImageSize): string {
	if (!path) return '';
	return serverUrl(server, '/photo/:/transcode', {
		width: size.width,
		height: size.height,
		minSize: 1,
		upscale: 1,
		url: path,
		'X-Plex-Token': server.token
	});
}

/** The original image, for when the transcoder can't make one. */
export function originalImageUrl(server: Server, path: string | undefined): string {
	if (!path) return '';
	if (/^https?:/.test(path)) return '';
	return serverUrl(server, path, { 'X-Plex-Token': server.token });
}

// --- transcoder -------------------------------------------------------------------

export type TranscodeDecision = { ok: boolean; text: string };

/**
 * Asks the server whether and how it would stream an item. Servers refuse a
 * transcode session that wasn't decided first, so this precedes start.m3u8.
 */
export async function transcodeDecision(
	server: Server,
	params: Record<string, string | number>
): Promise<TranscodeDecision> {
	const body = await getFrom<{
		MediaContainer?: { generalDecisionCode?: number; generalDecisionText?: string };
	}>(server, '/video/:/transcode/universal/decision', params);
	const code = body.MediaContainer?.generalDecisionCode ?? 0;
	return {
		ok: code >= 1000 && code < 2000,
		text: body.MediaContainer?.generalDecisionText ?? `decision ${code}`
	};
}

/** Ends a transcode session, so the server doesn't keep converting for a player that left. */
export async function stopTranscode(server: Server, session: string): Promise<void> {
	await send(serverUrl(server, '/video/:/transcode/universal/stop', { session }), {
		token: server.token,
		timeoutMs: 5000
	}).catch(() => {});
}

export function urlFor(server: Server, path: string, params?: Record<string, string | number>) {
	return serverUrl(server, path, params);
}
