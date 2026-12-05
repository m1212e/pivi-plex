// Entry point of the Plex app: speaks the host protocol over stdin/stdout
// (see @pivi/sdk/protocol.ts). The sign-in is Plex's PIN flow (app.plex.tv/link),
// the libraries, series and episodes come from the media server (api.ts) as
// the signed-in account, and playback is an item's direct stream.
import type { HomeCard } from '@pivi/sdk/dashboard';
import type { UiNode } from '@pivi/sdk/ui';
import { defineApp } from '@pivi/sdk/app';
import {
	account,
	children,
	createPin,
	imageUrl,
	playable,
	pollPin,
	sectionItems,
	sections,
	search,
	servers,
	streamUrl,
	vcodecOf,
	type Item,
	type Pin,
	type Server
} from './api';
import { choseServer, currentTokens, isSignedIn, loadSession, signOut, signedIn } from './auth';

const SCREEN_ID = 'browse';
const SIDEBAR_WIDTH = '14rem';
const DASHBOARD_CARDS = 15;
const EMPTY_ERROR = "Couldn't load this right now.";

function log(level: 'warn' | 'error', message: string) {
	console.error(`[${level}] ${message}`);
}

// --- state ---------------------------------------------------------------

let username: string | undefined;
let serverList: Server[] | undefined;
let server: Server | undefined;
// The library currently browsed, by its ratingKey, and its items.
let openLibrary: { item: Item; content?: Item[] } | undefined;
// The open show, with one shelf of episodes per season.
let openShow: { item: Item; seasons?: Item[]; episodesBySeason: Map<string, Item[]> } | undefined;
let searchState: { query: string; results?: Item[] } | undefined;
// The sign-in prompt while a PIN waits for the phone, or ended badly.
let signInStatus: { pin: Pin; status: 'pending' | 'expired' | 'error' } | undefined;
// Keys that last failed to load.
const failed = new Set<string>();

function token(): string {
	const current = currentTokens();
	if (!current) throw new Error('Nobody is signed in');
	return current.accessToken;
}

// --- rendering -----------------------------------------------------------

function itemCard(entry: Item): UiNode {
	return {
		type: 'mediaCard',
		title: entry.title,
		meta: entry.type === 'show' ? 'Series' : entry.type === 'movie' ? 'Movie' : '',
		image: server ? imageUrl(server, entry, token()) : '',
		shape: entry.type === 'show' || entry.type === 'movie' ? 'poster' : undefined,
		onSelect: `open:${entry.ratingKey}`
	};
}

function grid(cards: UiNode[], title?: string): UiNode {
	return { type: 'container', direction: 'row', wrap: true, title, children: cards };
}

function statusMessage(text: string, retry?: string): UiNode {
	return {
		type: 'container',
		direction: 'column',
		center: true,
		children: [
			{ type: 'text', value: text, variant: 'headline' },
			...(retry
				? [{ type: 'button', label: 'Try again', size: 'lg', onSelect: retry } as UiNode]
				: [])
		]
	};
}

function pending(key: string, retry: string): UiNode {
	return failed.has(key) ? statusMessage(EMPTY_ERROR, retry) : { type: 'spinner' };
}

function signInPrompt(): UiNode {
	const current = signInStatus;
	if (!current) return statusMessage('Sign in to Plex', 'signIn');
	const waiting = current.status === 'pending';
	return {
		type: 'container',
		direction: 'column',
		center: true,
		panel: true,
		children: [
			{ type: 'text', value: 'Sign in to Plex', variant: 'headline' },
			{ type: 'text', value: 'Go to app.plex.tv/link and enter', variant: 'headline' },
			{ type: 'text', value: current.pin.code, variant: 'display' },
			{
				type: 'text',
				value: waiting
					? 'Waiting for you to finish signing in…'
					: current.status === 'expired'
						? 'The code expired.'
						: 'Signing in failed.',
				variant: 'headline'
			},
			waiting
				? {
						type: 'button',
						label: 'Open on your phone',
						variant: 'solid',
						size: 'lg',
						action: {
							type: 'openOnPhone',
							url: `https://app.plex.tv/link#?code=${encodeURIComponent(current.pin.code)}`
						}
					}
				: {
						type: 'button',
						label: 'Get a new code',
						variant: 'solid',
						size: 'lg',
						onSelect: 'signIn'
					}
		]
	};
}

// The account's servers: pick one when there is more than one.
function serversView(): UiNode {
	if (!serverList) return pending('servers', 'signIn');
	if (serverList.length === 0) return statusMessage("This account can't reach any server.");
	return grid(
		serverList.map(
			(entry): UiNode => ({
				type: 'button',
				label: entry.name,
				variant: 'soft',
				size: 'lg',
				onSelect: `server:${entry.baseUrl}`
			})
		),
		'Pick a server'
	);
}

function librariesView(): UiNode {
	if (!openLibrary) return serversView();
	const content = openLibrary.content;
	if (!content) return pending(`library:${openLibrary.item.ratingKey}`, 'backToLibraries');
	return grid(content.map(itemCard), openLibrary.item.title);
}

function backButton(label: string, onSelect = 'back'): UiNode {
	return {
		type: 'container',
		direction: 'row',
		children: [
			{ type: 'button', label, icon: 'arrow-left', variant: 'soft', size: 'md', onSelect }
		]
	};
}

function episodeCard(entry: Item): UiNode {
	return {
		type: 'mediaCard',
		title: entry.title,
		meta: entry.grandparentTitle ?? '',
		image: server ? imageUrl(server, entry, token()) : '',
		badge: entry.duration ? `${Math.round(entry.duration / 60000)} min` : undefined,
		action: { type: 'session', sessionId: entry.ratingKey }
	};
}

function showView(open: NonNullable<typeof openShow>): UiNode {
	const shelves: UiNode[] = [];
	for (const season of open.seasons ?? []) {
		const seasonEpisodes = open.episodesBySeason.get(season.ratingKey);
		if (seasonEpisodes?.length) {
			shelves.push({
				type: 'shelf',
				title: season.title,
				children: seasonEpisodes.map(episodeCard)
			});
		}
	}
	const about: UiNode[] = [{ type: 'text', value: open.item.title, variant: 'display' }];
	if (open.item.summary) {
		about.push({ type: 'text', value: open.item.summary, variant: 'body', lines: 4 });
	}
	const body: UiNode[] =
		open.seasons === undefined
			? [pending(`show:${open.item.ratingKey}`, `open:${open.item.ratingKey}`)]
			: [...about, ...shelves];
	return {
		type: 'container',
		direction: 'column',
		children: [backButton('Back to library', 'backToLibrary'), ...body]
	};
}

function searchView(): UiNode {
	if (!searchState) return statusMessage('Type something to search.');
	const { query, results } = searchState;
	if (!results) return pending('search', 'retrySearch');
	if (results.length === 0) return statusMessage(`No results for "${query}".`);
	return grid(results.map(itemCard), `Results for "${query}"`);
}

function mainView(): UiNode {
	if (signInStatus) return signInPrompt();
	if (!isSignedIn()) return statusMessage('Sign in to Plex', 'signIn');
	if (!server) return serversView();
	if (openShow) return showView(openShow);
	if (openLibrary) return librariesView();
	if (searchState) return searchView();
	return serversView();
}

function sidebar(): UiNode {
	if (!isSignedIn() || !server) {
		return { type: 'container', direction: 'column', width: SIDEBAR_WIDTH, sticky: true, children: [] };
	}
	return {
		type: 'container',
		direction: 'column',
		width: SIDEBAR_WIDTH,
		sticky: true,
		justify: 'between',
		children: [
			{
				type: 'container',
				direction: 'column',
				children: [
					{
						type: 'textInput',
						label: 'Search',
						placeholder: 'Search',
						search: true,
						onInput: 'typing',
						onSubmit: 'search'
					},
					{ type: 'button', label: 'Libraries', variant: 'nav', icon: 'grid', onSelect: 'nav:libraries' },
					{ type: 'button', label: 'Switch server', variant: 'nav', icon: 'server', onSelect: 'nav:servers' }
				]
			},
			{
				type: 'container',
				direction: 'column',
				children: [
					{ type: 'text', value: username ?? server.name, variant: 'title' },
					{ type: 'button', label: 'Sign out', variant: 'nav', icon: 'log-out', onSelect: 'signOut' }
				]
			}
		]
	};
}

function publishScreen() {
	app.publishScreen({
		screenId: SCREEN_ID,
		root: {
			type: 'container',
			direction: 'row',
			alignStart: true,
			children: [sidebar(), { type: 'container', direction: 'column', grow: true, children: [mainView()] }]
		}
	});
}

function itemToCard(entry: Item): HomeCard {
	return {
		kind: 'suggestion',
		id: entry.ratingKey,
		title: entry.title,
		meta: 'Plex',
		image: server ? imageUrl(server, entry, token()) : '',
		action: { type: 'screen', screenId: SCREEN_ID }
	};
}

function publishDashboard() {
	const entries = openLibrary?.content ?? [];
	app.publishDashboard({ cards: entries.slice(0, DASHBOARD_CARDS).map(itemToCard) });
}

// --- loading -------------------------------------------------------------

async function load(key: string, run: () => Promise<void>) {
	failed.delete(key);
	try {
		await run();
	} catch (err) {
		failed.add(key);
		log('error', `${key} failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	publishScreen();
}

// After the account signs in: its name, its servers, then the first server.
async function onSignedIn() {
	const accessToken = token();
	username = await account(accessToken)
		.then((me) => me.username ?? me.title)
		.catch(() => undefined);
	await load('servers', async () => {
		serverList = await servers(accessToken);
	});
	const chosen = currentTokens()?.serverUrl;
	const match = serverList?.find((entry) => entry.baseUrl === chosen);
	server = match ?? (serverList?.length === 1 ? serverList[0] : undefined);
	openLibrary = undefined;
	openShow = undefined;
	searchState = undefined;
	publishScreen();
	if (server) {
		await choseServer(server.baseUrl, server.name);
		await loadLibraryContent();
	}
}

async function loadLibraryContent() {
	const current = server;
	if (!current) return;
	await load('library:first', async () => {
		const list = await sections(current, token());
		const first = list[0];
		if (first) {
			openLibrary = {
				item: first,
				content: await sectionItems(current, token(), first.ratingKey)
			};
			publishDashboard();
		}
	});
}

async function loadDashboard() {
	if (!openLibrary?.content) await loadLibraryContent();
	else publishDashboard();
}

// --- events --------------------------------------------------------------

let typingTimer: ReturnType<typeof setTimeout> | undefined;

function textOf(value: unknown): string {
	return typeof value === 'string' ? value.trim() : '';
}

async function onSignIn() {
	signInStatus = { pin: await createPin(), status: 'pending' };
	publishScreen();
	const { pin } = signInStatus;
	const deadline = Date.now() + 15 * 60_000;
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	while (Date.now() < deadline && signInStatus?.pin.id === pin.id) {
		await sleep(5000);
		if (signInStatus?.pin.id !== pin.id) return;
		try {
			const linked = await pollPin(pin.id);
			if (linked.authToken) {
				await signedIn(linked.authToken);
				signInStatus = undefined;
				publishScreen();
				return onSignedIn();
			}
		} catch (err) {
			log('error', `Plex sign-in poll failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	if (signInStatus?.pin.id === pin.id) {
		signInStatus = { pin, status: 'expired' };
		publishScreen();
	}
}

async function onSignOut() {
	await signOut();
	username = undefined;
	serverList = undefined;
	server = undefined;
	openLibrary = undefined;
	openShow = undefined;
	searchState = undefined;
	signInStatus = undefined;
	publishScreen();
}

function onPickServer(baseUrl: string) {
	const chosen = serverList?.find((entry) => entry.baseUrl === baseUrl);
	if (!chosen) return;
	server = chosen;
	openLibrary = undefined;
	openShow = undefined;
	searchState = undefined;
	publishScreen();
	void choseServer(chosen.baseUrl, chosen.name);
	void loadLibraryContent();
}

async function onOpen(ratingKey: string) {
	const current = server;
	if (!current) return;
	const library = openLibrary?.content?.find((entry) => entry.ratingKey === ratingKey);
	if (library) {
		openShow = undefined;
		openLibrary = { item: library };
		publishScreen();
		await load(`library:${ratingKey}`, async () => {
			openLibrary = {
				item: library,
				content: await sectionItems(current, token(), ratingKey)
			};
			publishDashboard();
		});
		return;
	}
	// A show opens its seasons' episodes. The item's own details are already
	// in the list it was opened from; seasons are fetched here.
	openShow = {
		item: { ratingKey, title: openShow?.item.title ?? 'Show', type: 'show' },
		episodesBySeason: new Map()
	};
	failed.delete(`show:${ratingKey}`);
	publishScreen();
	try {
		const seasons = await children(current, token(), ratingKey);
		openShow.seasons = seasons;
		const [first] = seasons;
		if (first) {
			openShow.episodesBySeason.set(
				first.ratingKey,
				await children(current, token(), first.ratingKey)
			);
		}
	} catch (err) {
		failed.add(`show:${ratingKey}`);
		log('error', `show ${ratingKey} failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	publishScreen();
}

async function runSearch(query: string) {
	const current = server;
	if (!current) return;
	const active: NonNullable<typeof searchState> = { query };
	searchState = active;
	openLibrary = undefined;
	openShow = undefined;
	failed.delete('search');
	publishScreen();
	try {
		active.results = await search(current, token(), query);
	} catch (err) {
		if (searchState === active) failed.add('search');
		log('error', `search "${query}" failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (searchState === active) publishScreen();
}

function onTyping(value: unknown) {
	const text = textOf(value);
	clearTimeout(typingTimer);
	if (text.length >= 2) typingTimer = setTimeout(() => void runSearch(text), 400);
}

function onSearch(value: unknown) {
	clearTimeout(typingTimer);
	const text = textOf(value);
	if (text) void runSearch(text);
}

function routeUiEvent(eventId: string, value: unknown) {
	if (eventId === 'typing') return onTyping(value);
	if (eventId === 'search') return onSearch(value);
	if (eventId === 'retrySearch') return searchState && void runSearch(searchState.query);
	if (eventId === 'signIn') return void onSignIn();
	if (eventId === 'signOut') return void onSignOut();
	if (eventId === 'back' || eventId === 'backToLibraries') {
		openLibrary = undefined;
		openShow = undefined;
		publishScreen();
		return;
	}
	if (eventId === 'backToLibrary') {
		openShow = undefined;
		publishScreen();
		return;
	}
	if (eventId === 'nav:libraries') {
		openLibrary = undefined;
		openShow = undefined;
		searchState = undefined;
		publishScreen();
		const current = server;
		if (current) {
			void load('sections', async () => {
				const list = await sections(current, token());
				const first = list[0];
				if (first) {
					openLibrary = {
						item: first,
						content: await sectionItems(current, token(), first.ratingKey)
					};
				}
			});
		}
		return;
	}
	if (eventId === 'nav:servers') {
		openLibrary = undefined;
		openShow = undefined;
		searchState = undefined;
		publishScreen();
		return;
	}
	const match = /^(open|server):(.+)$/.exec(eventId);
	if (!match) return;
	const [, kind, arg] = match;
	if (kind === 'server') onPickServer(arg);
	else void onOpen(arg);
}

// --- protocol ------------------------------------------------------------

let activated = false;

const app = defineApp(() => ({
	onActivate() {
		activated = true;
		return loadSession().then(() => {
			publishScreen();
			if (isSignedIn()) return onSignedIn();
		});
	},

	onLocale() {
		if (activated) publishScreen();
	},

	onRefreshDashboard() {
		if (activated && isSignedIn()) void loadDashboard();
	},

	onUiEvent(event) {
		if (event.screenId === SCREEN_ID) routeUiEvent(event.eventId, event.value);
	},

	resolveStream: async ({ sessionId }) => {
		const current = server;
		if (!current) throw new Error('No server picked');
		const playableItem = await playable(current, token(), sessionId);
		const container = playableItem.container.split(',').at(0) ?? 'mp4';
		return {
			videoUrl: streamUrl(current, playableItem.partKey, token()),
			videoContainer: container === 'webm' ? 'webm' : 'mp4',
			vcodec: vcodecOf(container),
			title: playableItem.title,
			duration: playableItem.duration
		};
	}
}));
