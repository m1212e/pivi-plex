// Everything the app shows, as pure functions of the app's state (Model), so
// screens and home cards can be tested without a host. plexApp.ts owns the
// state and the loading; this file only turns it into UI nodes and cards.
import type { HomeCard } from '@pivi/sdk/dashboard';
import type { HostIcon } from '@pivi/sdk/icons';
import type { UiNode } from '@pivi/sdk/ui';
import {
	BACKDROP,
	imageUrl,
	originalImageUrl,
	POSTER,
	THUMB,
	type Hub,
	type Item,
	type Library,
	type LibrarySort,
	type Server,
	type ServerResource
} from './api';
import { hasUsableConnection } from './connections';
import { episodeNumber } from './stream';

export const SCREEN_ID = 'browse';
const SIDEBAR_WIDTH = '14rem';
// The most cards one grid holds: a list is capped at MAX_LIST_ITEMS by the
// host, and a screen at MAX_SCREEN_NODES nodes.
export const LIBRARY_LIMIT = 1000;
const SKELETONS = 6;
const DASHBOARD_CARDS = 15;
// Every session action carries this, so the player asks resolveNext when a
// video ends: that marks it watched and plays the next episode.
export const PLAY_CONTEXT = 'plex';
const EMPTY_ERROR = "Couldn't load this right now.";

export type Route =
	| { name: 'home' }
	| { name: 'library'; key: string }
	| { name: 'search' }
	| { name: 'movie'; key: string }
	| { name: 'show'; key: string; season?: string }
	| { name: 'servers' };

export type LibraryState = {
	sort: LibrarySort;
	unwatched: boolean;
	items: Item[];
	total?: number;
	loading: boolean;
	failed: boolean;
};

export type ShowState = {
	show?: Item;
	seasons?: Item[];
	episodes?: Item[];
	failed: boolean;
};

export type SignInState =
	| { status: 'starting' }
	| { status: 'pending'; code: string; phoneUrl: string }
	| { status: 'failed' };

export type Phase =
	| 'starting'
	| 'signedOut'
	| 'signingIn'
	| 'loadingServers'
	| 'serversFailed'
	| 'noServers'
	| 'pickServer'
	| 'connecting'
	| 'unreachable'
	| 'ready';

export type Model = {
	phase: Phase;
	// Shown on the sign-in card, e.g. why the account was signed out.
	notice?: string;
	signIn?: SignInState;
	account?: string;
	servers?: ServerResource[];
	// The server being connected to, or that couldn't be reached.
	target?: ServerResource;
	server?: Server;
	libraries?: Library[];
	librariesFailed: boolean;
	stack: Route[];
	hubs?: Hub[];
	hubsFailed: boolean;
	libraryStates: Map<string, LibraryState>;
	items: Map<string, Item>;
	shows: Map<string, ShowState>;
	failedItems: Set<string>;
	search: { text: string; results?: Item[]; failed: boolean };
	recent: readonly string[];
};

export function emptyModel(): Model {
	return {
		phase: 'starting',
		librariesFailed: false,
		stack: [{ name: 'home' }],
		hubsFailed: false,
		libraryStates: new Map(),
		items: new Map(),
		shows: new Map(),
		failedItems: new Set(),
		search: { text: '', failed: false },
		recent: []
	};
}

export function currentRoute(model: Model): Route {
	return model.stack.at(-1) ?? { name: 'home' };
}

// --- formatting ---------------------------------------------------------------

/** "1 h 52 min", "42 min". */
export function formatDuration(totalSeconds: number | undefined): string {
	if (!totalSeconds || totalSeconds < 60) return totalSeconds ? '1 min' : '';
	const minutes = Math.round(totalSeconds / 60);
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;
	if (!hours) return `${minutes} min`;
	return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** How far into an item the account is, 0..1, or undefined when it isn't started. */
export function progressOf(item: Item): number | undefined {
	if (item.type === 'show' || item.type === 'season') return undefined;
	if (item.viewOffset && item.duration) {
		return Math.min(1, Math.max(0, item.viewOffset / item.duration));
	}
	return item.viewCount ? 1 : undefined;
}

function isWatched(item: Item): boolean {
	if (item.type === 'show' || item.type === 'season') {
		return !!item.leafCount && item.viewedLeafCount === item.leafCount;
	}
	return !!item.viewCount && !item.viewOffset;
}

function unwatchedBadge(item: Item): string | undefined {
	if (item.leafCount === undefined) return undefined;
	const left = item.leafCount - (item.viewedLeafCount ?? 0);
	if (left <= 0) return 'Watched';
	return `${left} new`;
}

function timeLeft(item: Item): string | undefined {
	if (!item.viewOffset || !item.duration) return undefined;
	return `${formatDuration(item.duration - item.viewOffset)} left`;
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? '' : 's'}`;
}

// --- cards --------------------------------------------------------------------

function image(server: Server | undefined, path: string | undefined, size = POSTER) {
	return server ? imageUrl(server, path, size) : '';
}

function fallback(server: Server | undefined, path: string | undefined) {
	return (server && originalImageUrl(server, path)) || undefined;
}

function playAction(item: Item) {
	return { type: 'session' as const, sessionId: item.key, context: PLAY_CONTEXT };
}

/** A card for anything in a grid or shelf: movies and shows open their page, episodes play. */
export function itemCard(model: Model, item: Item): UiNode {
	const server = model.server;
	if (item.type === 'episode') return episodeCard(model, item, true);
	if (item.type === 'season') {
		return {
			type: 'mediaCard',
			title: item.parentTitle ?? item.title,
			meta: item.title,
			image: image(server, item.thumb ?? item.parentThumb),
			fallbackImage: fallback(server, item.thumb ?? item.parentThumb),
			shape: 'poster',
			badge: unwatchedBadge(item),
			onSelect: `open:${item.key}`
		};
	}
	const meta =
		item.type === 'show'
			? [item.year, item.childCount ? plural(item.childCount, 'season') : undefined]
			: [item.year, formatDuration(item.duration)];
	return {
		type: 'mediaCard',
		title: item.title,
		meta: meta.filter(Boolean).join(' · '),
		image: image(server, item.thumb),
		fallbackImage: fallback(server, item.thumb),
		shape: 'poster',
		badge: item.type === 'show' ? unwatchedBadge(item) : isWatched(item) ? 'Watched' : undefined,
		progress: item.type === 'show' ? undefined : progressOf(item),
		onSelect: `open:${item.key}`
	};
}

/** An episode, playing on select. With `withShow` it is titled by its show (in mixed rows). */
export function episodeCard(model: Model, item: Item, withShow = false): UiNode {
	const server = model.server;
	const number = episodeNumber(item);
	const picture = item.thumb ?? item.grandparentArt ?? item.grandparentThumb;
	return {
		type: 'mediaCard',
		title: withShow ? (item.grandparentTitle ?? item.title) : item.title,
		meta: withShow
			? [number, item.title].filter(Boolean).join(' · ')
			: [number, formatDuration(item.duration)].filter(Boolean).join(' · '),
		image: image(server, picture, THUMB),
		fallbackImage: fallback(server, picture),
		shape: 'video',
		badge: withShow ? formatDuration(item.duration) || undefined : undefined,
		progress: progressOf(item),
		action: playAction(item)
	};
}

// --- shared pieces ------------------------------------------------------------

function icon(path: HostIcon): UiNode {
	return { type: 'icon', path, size: 'large' };
}

function text(value: string, variant: 'title' | 'subtitle' | 'body' | 'headline' | 'display' = 'body', lines?: number): UiNode {
	return { type: 'text', value, variant, ...(lines ? { lines } : {}) };
}

function button(label: string, onSelect: string, extra: Partial<Extract<UiNode, { type: 'button' }>> = {}): UiNode {
	return { type: 'button', label, onSelect, ...extra };
}

function column(children: UiNode[], extra: Partial<Extract<UiNode, { type: 'container' }>> = {}): UiNode {
	return { type: 'container', direction: 'column', children, ...extra };
}

function row(children: UiNode[], extra: Partial<Extract<UiNode, { type: 'container' }>> = {}): UiNode {
	return { type: 'container', direction: 'row', children, ...extra };
}

/** A centered message with an icon and optional buttons, for empty, failed and waiting states. */
export function message(
	headline: string,
	options: { icon?: HostIcon; body?: string; buttons?: UiNode[]; panel?: boolean } = {}
): UiNode {
	return column(
		[
			...(options.icon ? [icon(options.icon)] : []),
			text(headline, 'headline'),
			...(options.body ? [text(options.body, 'body')] : []),
			...(options.buttons?.length ? [row(options.buttons)] : [])
		],
		{ center: true, panel: options.panel }
	);
}

function failure(retry: string): UiNode {
	return message(EMPTY_ERROR, {
		icon: 'alert',
		buttons: [button('Try again', retry, { size: 'lg', icon: 'refresh' })]
	});
}

function spinner(): UiNode {
	return { type: 'spinner' };
}

function backRow(): UiNode {
	return row([button('Back', 'back', { icon: 'arrow-left', variant: 'soft', size: 'md' })]);
}

// --- signed out / sign-in -------------------------------------------------------

function signedOutView(model: Model): UiNode {
	return message('Sign in to Plex', {
		icon: 'user',
		body: model.notice ?? 'Watch the movies and shows on your Plex Media Server.',
		panel: true,
		buttons: [button('Sign in', 'signIn', { variant: 'solid', size: 'lg', icon: 'log-in' })]
	});
}

function signInView(model: Model): UiNode {
	const state = model.signIn;
	if (!state || state.status === 'starting') {
		return column([text('Sign in to Plex', 'headline'), spinner()], { center: true, panel: true });
	}
	if (state.status === 'failed') {
		return message("Couldn't start the sign-in", {
			icon: 'alert',
			body: 'Plex could not be reached. Check the internet connection and try again.',
			panel: true,
			buttons: [
				button('Try again', 'signIn', { variant: 'solid', size: 'lg', icon: 'refresh' }),
				button('Cancel', 'cancelSignIn', { size: 'lg' })
			]
		});
	}
	return column(
		[
			icon('user'),
			text('Sign in to Plex', 'headline'),
			text('Go to plex.tv/link and enter', 'headline'),
			text(state.code, 'display'),
			text('Waiting for you to finish signing in…', 'body'),
			row([
				{
					type: 'button',
					label: 'Open on your phone',
					variant: 'solid',
					size: 'lg',
					icon: 'smartphone',
					action: { type: 'openOnPhone', url: state.phoneUrl }
				},
				button('Cancel', 'cancelSignIn', { size: 'lg' })
			])
		],
		{ center: true, panel: true }
	);
}

// --- servers ------------------------------------------------------------------

function serverLabel(resource: ServerResource): string {
	return resource.owned ? resource.name : `${resource.name} (shared by ${resource.sharedBy ?? 'a friend'})`;
}

function serversView(model: Model): UiNode {
	const servers = model.servers ?? [];
	return column(
		[
			...(model.server ? [backRow()] : []),
			text('Pick a server', 'headline'),
			...servers.map((resource) =>
				button(serverLabel(resource), `server:${resource.id}`, {
					variant: model.server?.id === resource.id ? 'solid' : 'soft',
					size: 'lg',
					icon: 'library'
				})
			)
		],
		{ center: true, panel: true }
	);
}

function unreachableView(model: Model): UiNode {
	const target = model.target;
	const name = target?.name ?? 'your server';
	const usable = target ? hasUsableConnection(target) : false;
	const buttons = [
		button('Try again', 'retry', { variant: 'solid', size: 'lg', icon: 'refresh' }),
		...((model.servers?.length ?? 0) > 1 ? [button('Switch server', 'servers', { size: 'lg', icon: 'library' })] : []),
		button('Sign out', 'signOut', { size: 'lg', icon: 'log-out' })
	];
	return message(`Can't reach ${name}`, {
		icon: 'alert',
		panel: true,
		body: usable
			? `${name} didn't answer. Make sure it is running and reachable from the internet, then try again.`
			: `pivi reaches Plex servers over the internet on port 443. In Plex on the server, open Settings, Remote Access, turn it on and set the public port manually to 443, so ${name} can be reached from pivi.`,
		buttons
	});
}

// --- home, libraries, search ----------------------------------------------------

function homeView(model: Model): UiNode {
	if (!model.hubs) return model.hubsFailed ? failure('retry') : spinner();
	if (model.hubs.length === 0) {
		return message('Nothing here yet', {
			icon: 'film',
			body: 'Movies and shows you add to your Plex libraries show up here.'
		});
	}
	return column(
		model.hubs.map(
			(hub): UiNode => ({
				type: 'shelf',
				title: hub.title,
				children: hub.items.slice(0, 50).map((item) => itemCard(model, item))
			})
		)
	);
}

const SORT_LABELS: Record<LibrarySort, string> = {
	title: 'A–Z',
	added: 'Recently added',
	released: 'Newest'
};

function libraryView(model: Model, key: string): UiNode {
	const library = model.libraries?.find((entry) => entry.key === key);
	const state = model.libraryStates.get(key);
	const controls = row([
		...(Object.keys(SORT_LABELS) as LibrarySort[]).map((sort) =>
			button(SORT_LABELS[sort], `sort:${sort}`, {
				variant: state?.sort === sort ? 'solid' : 'soft',
				size: 'md'
			})
		),
		button('Unwatched', 'toggleUnwatched', {
			variant: state?.unwatched ? 'solid' : 'soft',
			size: 'md',
			icon: 'eye'
		})
	]);
	const header = column([text(library?.title ?? 'Library', 'headline'), controls]);
	if (!state || (state.items.length === 0 && !state.failed && state.total === undefined)) {
		return column([header, spinner()]);
	}
	if (state.items.length === 0 && state.failed) return column([header, failure('retry')]);
	if (state.items.length === 0) {
		return column([
			header,
			message(state.unwatched ? "You've watched everything here" : 'This library is empty', { icon: 'film' })
		]);
	}
	const capped = state.items.slice(0, LIBRARY_LIMIT);
	const more = (state.total ?? 0) > state.items.length && state.items.length < LIBRARY_LIMIT && !state.failed;
	const grid: UiNode = {
		type: 'container',
		direction: 'row',
		wrap: true,
		onReachEnd: more ? `more:${key}` : undefined,
		children: [
			...capped.map((item) => itemCard(model, item)),
			...(more ? Array.from({ length: SKELETONS }, (): UiNode => ({ type: 'skeleton', shape: 'poster' })) : [])
		]
	};
	const tail: UiNode[] = [];
	if (state.failed && state.items.length) tail.push(failure(`more:${key}`));
	if ((state.total ?? 0) > LIBRARY_LIMIT && state.items.length >= LIBRARY_LIMIT) {
		tail.push(
			text(
				`Showing the first ${LIBRARY_LIMIT} of ${state.total}. Sort, filter or search to find the rest.`,
				'body'
			)
		);
	}
	return column([header, grid, ...tail]);
}

function searchView(model: Model): UiNode {
	const { text: query, results, failed } = model.search;
	if (!query) {
		if (model.recent.length === 0) {
			return message('Search your server', { icon: 'search', body: 'Find movies, shows and episodes.' });
		}
		return column(
			model.recent.map((entry, i) => button(entry, `recent:${i}`, { icon: 'history', variant: 'soft' })),
			{ title: 'Recent searches' }
		);
	}
	if (!results) return failed ? failure('retry') : spinner();
	if (results.length === 0) return message(`No results for "${query}"`, { icon: 'search' });
	const groups: [string, string][] = [
		['movie', 'Movies'],
		['show', 'Shows'],
		['episode', 'Episodes']
	];
	return column(
		groups.flatMap(([type, title]) => {
			const matches = results.filter((item) => item.type === type);
			return matches.length
				? [{ type: 'shelf', title, children: matches.map((item) => itemCard(model, item)) } as UiNode]
				: [];
		}),
		{ title: `Results for "${query}"` }
	);
}

// --- detail pages ---------------------------------------------------------------

function watchedButton(item: Item): UiNode {
	return isWatched(item)
		? button('Mark as unwatched', `unwatched:${item.key}`, { icon: 'eye', size: 'lg' })
		: button('Mark as watched', `watched:${item.key}`, { icon: 'check', size: 'lg' });
}

function credits(item: Item): UiNode[] {
	const lines = [
		item.genres.length ? item.genres.slice(0, 4).join(', ') : undefined,
		item.directors.length ? `Directed by ${item.directors.slice(0, 3).join(', ')}` : undefined,
		item.cast.length ? `Starring ${item.cast.slice(0, 5).join(', ')}` : undefined
	];
	return lines.flatMap((line) => (line ? [text(line, 'body', 2)] : []));
}

function movieView(model: Model, key: string): UiNode {
	const item = model.items.get(key);
	if (!item) return column([backRow(), model.failedItems.has(key) ? failure('retry') : spinner()]);
	const badge = [item.year, formatDuration(item.duration), item.contentRating, timeLeft(item) ?? (isWatched(item) ? 'Watched' : undefined)]
		.filter(Boolean)
		.join(' · ');
	return column([
		backRow(),
		{
			type: 'hero',
			title: item.title,
			description: item.summary ?? '',
			image: image(model.server, item.art ?? item.thumb, BACKDROP),
			fallbackImage: fallback(model.server, item.art ?? item.thumb),
			badge: badge || undefined,
			source: 'Plex',
			action: playAction(item)
		},
		row([watchedButton(item)]),
		...credits(item)
	]);
}

/** The episode to offer first: the one in progress, else the first unwatched, else the first. */
export function upNext(episodes: Item[]): Item | undefined {
	return (
		episodes.find((episode) => episode.viewOffset && !isWatched(episode)) ??
		episodes.find((episode) => !episode.viewCount) ??
		episodes[0]
	);
}

function showView(model: Model, route: Extract<Route, { name: 'show' }>): UiNode {
	const state = model.shows.get(route.key);
	if (!state?.show || !state.seasons || !state.episodes) {
		return column([backRow(), state?.failed ? failure('retry') : spinner()]);
	}
	const { show, seasons, episodes } = state;
	const next = upNext(episodes);
	const seasonKey =
		route.season && seasons.some((season) => season.key === route.season)
			? route.season
			: (next?.parentKey ?? seasons[0]?.key);
	const season = seasons.find((entry) => entry.key === seasonKey);
	const seasonEpisodes = episodes.filter((episode) => episode.parentKey === seasonKey);
	const badge = [
		show.year,
		plural(seasons.length, 'season'),
		show.contentRating,
		next ? `Up next: ${episodeNumber(next) || next.title}` : undefined
	]
		.filter(Boolean)
		.join(' · ');
	const children: UiNode[] = [
		backRow(),
		{
			type: 'hero',
			title: show.title,
			description: show.summary ?? '',
			image: image(model.server, show.art ?? show.thumb, BACKDROP),
			fallbackImage: fallback(model.server, show.art ?? show.thumb),
			badge,
			source: 'Plex',
			action: next ? playAction(next) : { type: 'screen', screenId: SCREEN_ID }
		}
	];
	if (seasons.length > 1) {
		children.push(
			row(
				seasons.map((entry) =>
					button(entry.title, `season:${route.key}:${entry.key}`, {
						variant: entry.key === seasonKey ? 'solid' : 'soft',
						size: 'md'
					})
				),
				{ wrap: true }
			)
		);
	}
	if (season) {
		children.push(
			row([
				isWatched(season)
					? button(`Mark ${season.title} as unwatched`, `unwatched:${season.key}`, { icon: 'eye', size: 'md' })
					: button(`Mark ${season.title} as watched`, `watched:${season.key}`, { icon: 'check', size: 'md' })
			])
		);
	}
	children.push(
		seasonEpisodes.length
			? {
					type: 'container',
					direction: 'row',
					wrap: true,
					title: season?.title,
					children: seasonEpisodes.slice(0, LIBRARY_LIMIT).map((episode) => episodeCard(model, episode))
				}
			: message('No episodes in this season', { icon: 'tv' })
	);
	children.push(...credits(show));
	return column(children);
}

// --- frame ----------------------------------------------------------------------

function navButton(label: string, onSelect: string, iconName: HostIcon, selected: boolean): UiNode {
	return { type: 'button', label, onSelect, icon: iconName, variant: 'nav', selected };
}

function sidebar(model: Model): UiNode {
	const route = currentRoute(model);
	const root = model.stack[0] ?? route;
	const ready = model.phase === 'ready';
	const top: UiNode[] = ready
		? [
				{
					type: 'textInput',
					label: 'Search',
					placeholder: 'Search',
					search: true,
					onInput: 'typing',
					onSubmit: 'search',
					suggestions: model.recent.slice(0, 5) as string[]
				},
				navButton('Home', 'nav:home', 'home', root.name === 'home'),
				...(model.libraries ?? []).map((library) =>
					navButton(
						library.title,
						`nav:library:${library.key}`,
						library.type === 'show' ? 'tv' : 'film',
						root.name === 'library' && root.key === library.key
					)
				)
			]
		: [];
	const bottom: UiNode[] = [];
	if (model.account) bottom.push(text(model.account, 'title'));
	if (model.server) bottom.push(text(model.server.name, 'body'));
	if ((model.servers?.length ?? 0) > 1 && ready) {
		bottom.push(navButton('Switch server', 'servers', 'library', root.name === 'servers'));
	}
	if (model.account || model.phase === 'ready' || model.phase === 'unreachable' || model.phase === 'pickServer') {
		bottom.push(navButton('Sign out', 'signOut', 'log-out', false));
	}
	return column([column(top), column(bottom)], {
		width: SIDEBAR_WIDTH,
		sticky: true,
		justify: 'between'
	});
}

function mainView(model: Model): UiNode {
	switch (model.phase) {
		case 'starting':
		case 'loadingServers':
			return spinner();
		case 'signedOut':
			return signedOutView(model);
		case 'signingIn':
			return signInView(model);
		case 'serversFailed':
			return message("Couldn't load your servers", {
				icon: 'alert',
				body: 'Plex could not be reached. Check the internet connection and try again.',
				panel: true,
				buttons: [
					button('Try again', 'retry', { variant: 'solid', size: 'lg', icon: 'refresh' }),
					button('Sign out', 'signOut', { size: 'lg', icon: 'log-out' })
				]
			});
		case 'noServers':
			return message('No Plex servers', {
				icon: 'library',
				body: 'This account has no Plex Media Server and none is shared with it.',
				panel: true,
				buttons: [
					button('Check again', 'retry', { variant: 'solid', size: 'lg', icon: 'refresh' }),
					button('Sign out', 'signOut', { size: 'lg', icon: 'log-out' })
				]
			});
		case 'pickServer':
			return serversView(model);
		case 'connecting':
			return column([text(`Connecting to ${model.target?.name ?? 'your server'}…`, 'headline'), spinner()], {
				center: true
			});
		case 'unreachable':
			return unreachableView(model);
		case 'ready':
			return routeView(model);
	}
}

function routeView(model: Model): UiNode {
	const route = currentRoute(model);
	switch (route.name) {
		case 'home':
			return homeView(model);
		case 'library':
			return libraryView(model, route.key);
		case 'search':
			return searchView(model);
		case 'movie':
			return movieView(model, route.key);
		case 'show':
			return showView(model, route);
		case 'servers':
			return serversView(model);
	}
}

export function screen(model: Model): UiNode {
	return row([sidebar(model), column([mainView(model)], { grow: true })], { alignStart: true });
}

// --- home cards -----------------------------------------------------------------

function homeCard(model: Model, item: Item, kind: 'resume' | 'suggestion'): HomeCard | undefined {
	const server = model.server;
	if (!server || (item.type !== 'movie' && item.type !== 'episode' && item.type !== 'clip')) return undefined;
	const episode = item.type === 'episode';
	const picture = episode ? (item.thumb ?? item.grandparentArt ?? item.grandparentThumb) : (item.art ?? item.thumb);
	const subtitle = episode
		? [episodeNumber(item), item.title].filter(Boolean).join(' · ')
		: [item.year, formatDuration(item.duration)].filter(Boolean).join(' · ');
	const common = {
		id: item.key,
		title: episode ? (item.grandparentTitle ?? item.title) : item.title,
		image: imageUrl(server, picture, THUMB),
		fallbackImage: originalImageUrl(server, picture) || undefined,
		action: playAction(item)
	};
	const progress = progressOf(item);
	if (kind === 'resume' && progress !== undefined && progress < 1) {
		return { kind: 'resume', ...common, subtitle: subtitle || 'Plex', progress };
	}
	return { kind: 'suggestion', ...common, meta: subtitle ? `Plex · ${subtitle}` : 'Plex' };
}

/**
 * The home cards: what the account is watching (with progress), then the
 * newest movies and episodes. Only playable items, since a card can't open a
 * particular page of the app.
 */
export function dashboardCards(model: Model, continueWatching: Item[]): HomeCard[] {
	const seen = new Set<string>();
	const cards: HomeCard[] = [];
	const add = (card: HomeCard | undefined) => {
		if (!card || seen.has(card.id) || cards.length >= DASHBOARD_CARDS) return;
		seen.add(card.id);
		cards.push(card);
	};
	for (const item of continueWatching) add(homeCard(model, item, 'resume'));
	const recent = (model.hubs ?? []).filter((hub) => /recent/i.test(hub.id));
	for (const hub of recent) for (const item of hub.items) add(homeCard(model, item, 'suggestion'));
	return cards;
}
