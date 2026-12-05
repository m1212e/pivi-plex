// The Plex APIs: the account one (plex.tv/api/v2, the documented app
// authentication: a PIN the person enters at app.plex.tv/link, then the
// resources the account can reach) and the server one (the media server
// itself: sections, items, children and the direct stream of a part).
//
// Every published server answers on *.plex.direct, which the manifest
// allows, so the app can reach any server the account can without being
// rebuilt for it.
const CLIENT_ID = 'pivi-plex-app';
const ACCOUNT_BASE = 'https://plex.tv/api/v2';

export class ApiError extends Error {}

function headers(token?: string): Record<string, string> {
	return {
		accept: 'application/json',
		'X-Plex-Client-Identifier': CLIENT_ID,
		...(token ? { 'X-Plex-Token': token } : {})
	};
}

async function get<T>(url: string, token?: string): Promise<T> {
	const response = await fetch(url, {
		headers: headers(token),
		signal: AbortSignal.timeout(15_000)
	});
	if (!response.ok) throw new ApiError(`Plex answered ${response.status}`);
	return (await response.json()) as T;
}

// --- sign-in (the PIN flow behind app.plex.tv/link) ------------------------

export type Pin = { id: number; code: string };

export async function createPin(): Promise<Pin> {
	const response = await fetch(`${ACCOUNT_BASE}/pins?strong=true`, {
		method: 'POST',
		headers: headers(),
		signal: AbortSignal.timeout(10_000)
	});
	if (!response.ok) throw new ApiError(`Plex answered ${response.status}`);
	const pin = (await response.json()) as Pin;
	if (!pin?.id || !pin.code) throw new ApiError('Plex gave no sign-in code');
	return pin;
}

export type LinkedPin = Pin & { authToken?: string };

export async function pollPin(id: number): Promise<LinkedPin> {
	const pin = await get<LinkedPin>(`${ACCOUNT_BASE}/pins/${id}`);
	return pin;
}

// --- account --------------------------------------------------------------

export type Account = { username?: string; title?: string };

export async function account(token: string): Promise<Account> {
	const body = await get<{ username?: string; title?: string }>(
		`${ACCOUNT_BASE}/account`,
		token
	);
	return body;
}

// --- servers ---------------------------------------------------------------

export type Server = {
	name: string;
	// The published https connection, on *.plex.direct.
	baseUrl: string;
	clientIdentifier: string;
};

type Resource = {
	name: string;
	provides: string;
	connections: { address: string; port: number; uri: string; local: boolean }[];
	clientIdentifier: string;
	owned?: boolean;
};

export async function servers(token: string): Promise<Server[]> {
	const body = await get<{ resources?: Resource[] }>(
		`${ACCOUNT_BASE}/resources?includeHttps=1&includeRelay=1`,
		token
	);
	return (body.resources ?? [])
		.filter((resource) => resource.provides.split(',').includes('server'))
		.flatMap((resource) => {
			const connection = resource.connections.find(
				(entry) => entry.uri.startsWith('https://')
			);
			return connection ? [{ name: resource.name, baseUrl: connection.uri.replace(/\/$/, ''), clientIdentifier: resource.clientIdentifier }] : [];
		});
}

// --- server content --------------------------------------------------------

export type Item = {
	ratingKey: string;
	title: string;
	type: string;
	summary?: string;
	grandparentTitle?: string;
	duration?: number;
	year?: number;
	thumb?: string;
};

export function imageUrl(server: Server, item: Item, token: string): string {
	return item.thumb ? `${server.baseUrl}${item.thumb}?X-Plex-Token=${token}` : '';
}

type Container = { MediaContainer?: { Metadata?: Item[]; Directory?: Item[]; Size?: number } };

async function list(server: Server, token: string, path: string): Promise<Item[]> {
	const body = await get<Container>(`${server.baseUrl}${path}`, token);
	const container = body.MediaContainer;
	return container?.Metadata ?? container?.Directory ?? [];
}

export async function sections(server: Server, token: string): Promise<Item[]> {
	const body = await get<Container>(`${server.baseUrl}/library/sections`, token);
	return body.MediaContainer?.Directory ?? [];
}

export async function sectionItems(
	server: Server,
	token: string,
	sectionKey: string
): Promise<Item[]> {
	return list(server, token, `/library/sections/${sectionKey}/all`);
}

export async function children(
	server: Server,
	token: string,
	ratingKey: string
): Promise<Item[]> {
	return list(server, token, `/library/metadata/${ratingKey}/children`);
}

export async function search(server: Server, token: string, query: string): Promise<Item[]> {
	const body = await get<Container>(
		`${server.baseUrl}/hubs/search?query=${encodeURIComponent(query)}`,
		token
	);
	const hubs = (body.MediaContainer ?? ({} as { Metadata?: Item[] })) as unknown as {
		Metadata?: Item[];
		Hub?: { Metadata?: Item[] }[];
	};
	// One hub per media type, flattened into a single results list.
	const inHubs = (hubs.Hub ?? []).flatMap((hub) => hub.Metadata ?? []);
	return [...inHubs, ...(hubs.Metadata ?? [])];
}

// --- playback --------------------------------------------------------------

type Part = { key: string; container?: string };
type Media = { Part?: Part[] };
export type Playable = { title: string; duration: number; partKey: string; container: string };

/** The direct stream of an episode or movie, played as is by the host. */
export async function playable(server: Server, token: string, ratingKey: string): Promise<Playable> {
	const body = await get<Container>(`${server.baseUrl}/library/metadata/${ratingKey}`, token);
	const item = body.MediaContainer?.Metadata?.[0];
	const media: Media | undefined = (item as unknown as { Media?: Media[] })?.Media?.[0];
	const part = media?.Part?.[0];
	if (!part?.key) throw new ApiError('Nothing playable in this item');
	return {
		title: item?.title ?? '',
		duration: Math.round((item?.duration ?? 0) / 1000),
		partKey: part.key,
		container: part.container ?? 'mp4'
	};
}

export function streamUrl(server: Server, partKey: string, token: string): string {
	return `${server.baseUrl}${partKey}?X-Plex-Token=${token}`;
}

/** The codec pivi's player names, from the codec Plex reports in the container. */
export function vcodecOf(container: string): string {
	return container.includes('av1') ? 'av01' : 'avc1';
}
