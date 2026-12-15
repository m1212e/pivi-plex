// The Plex app's state and behavior: sign-in, picking and connecting to a
// server, loading what the screen shows, and playback. It renders through
// views.ts and talks to Plex through api.ts, so main.ts only connects it to
// the host, and tests drive it with a fake host.
import { randomUUID } from 'node:crypto';
import type { AppContext, AppHandlers } from '@pivi/sdk/app';
import type { PlaybackProgress } from '@pivi/sdk/protocol';
import {
	authUrl,
	checkPin,
	configureClient,
	createPin,
	fetchAccount,
	fetchChildren,
	fetchContinueWatching,
	fetchEpisodes,
	fetchHomeHubs,
	fetchItem,
	fetchLibraries,
	fetchLibraryPage,
	fetchServers,
	PlexError,
	reportTimeline,
	search,
	setWatched,
	type Item,
	type LibrarySort,
	type Pin,
	type Server,
	type ServerResource
} from './api';
import * as auth from './auth';
import { connect } from './connections';
import { clearRecentSearches, loadRecentSearches, recentSearches, rememberSearch } from './recentSearches';
import { planStream, resolvePlan } from './stream';
import { ProgressStore, resumePosition } from './progress';
import {
	currentRoute,
	dashboardCards,
	emptyModel,
	LIBRARY_LIMIT,
	screen,
	SCREEN_ID,
	type LibraryState,
	type Model,
	type Route
} from './views';

const PAGE_SIZE = 100;
const POLL_INTERVAL_MS = 2000;
// A new code is fetched when one expires, this many times, before giving up.
const PIN_RENEWALS = 3;
const TYPING_DELAY_MS = 400;
// How long a stream request waits for the server connection at startup.
const READY_TIMEOUT_MS = 20_000;

/** The part of the host connection the app uses, so tests can pass a fake. */
export type Host = Pick<AppContext, 'publishScreen' | 'publishDashboard' | 'openOnPhone' | 'log' | 'locale'>;

export type PlexAppOptions = {
	// Swapped in tests to avoid waiting.
	pollIntervalMs?: number;
	typingDelayMs?: number;
	connectServer?: typeof connect;
};

export function createPlexApp(host: Host, options: PlexAppOptions = {}): AppHandlers & { dispose(): void } {
	const pollInterval = options.pollIntervalMs ?? POLL_INTERVAL_MS;
	const typingDelay = options.typingDelayMs ?? TYPING_DELAY_MS;
	const connectServer = options.connectServer ?? connect;

	let model: Model = emptyModel();
	let activated = false;
	// Bumped whenever the account or server changes, so answers that arrive
	// for the previous one are dropped.
	let generation = 0;
	let signInAttempt = 0;
	let typingTimer: ReturnType<typeof setTimeout> | undefined;
	let searchSerial = 0;
	let continueWatching: Item[] = [];
	// Waiters for the server connection, for streams requested during startup.
	let readyWaiters: (() => void)[] = [];

	const log = (level: 'info' | 'warn' | 'error', text: string) => host.log(level, text);
	const describe = (err: unknown) => (err instanceof Error ? err.message : String(err));

	// --- publishing --------------------------------------------------------

	let publishQueued = false;
	function publish() {
		if (!activated || publishQueued) return;
		publishQueued = true;
		queueMicrotask(() => {
			publishQueued = false;
			host.publishScreen({ screenId: SCREEN_ID, root: screen(model) });
		});
	}

	function publishDashboard() {
		if (!activated) return;
		host.publishDashboard({
			cards: model.phase === 'ready' ? dashboardCards(model, continueWatching) : []
		});
	}

	function setPhase(phase: Model['phase']) {
		model.phase = phase;
		if (phase === 'ready') {
			for (const resolve of readyWaiters) resolve();
			readyWaiters = [];
		}
		publish();
	}

	// --- failures ----------------------------------------------------------

	// A refused token on a server request: either the account was signed out
	// elsewhere (then sign out here too) or only this server's access went.
	async function onUnauthorized() {
		const token = auth.accessToken();
		if (!token) return;
		try {
			await fetchAccount(token);
		} catch (err) {
			if (err instanceof PlexError && err.unauthorized) {
				await signOut('Your Plex sign-in has ended. Sign in again to continue.');
			}
		}
	}

	/** Runs a load for the current server, dropping its answer if the server changed meanwhile. */
	async function load<T>(run: (server: Server) => Promise<T>): Promise<{ value: T } | { error: unknown } | undefined> {
		const server = model.server;
		if (!server) return undefined;
		const started = generation;
		try {
			const value = await run(server);
			return started === generation ? { value } : undefined;
		} catch (error) {
			if (started !== generation) return undefined;
			log('warn', describe(error));
			if (error instanceof PlexError && error.unauthorized) void onUnauthorized();
			return { error };
		}
	}

	// --- sign-in -------------------------------------------------------------

	async function startSignIn() {
		const attempt = ++signInAttempt;
		model.notice = undefined;
		model.signIn = { status: 'starting' };
		setPhase('signingIn');
		let renewals = 0;
		const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
		const current = () => attempt === signInAttempt && model.phase === 'signingIn';

		while (current()) {
			let pins: [Pin, Pin];
			try {
				// A short code to type at plex.tv/link, and a strong one for the
				// link the phone opens. Whichever gets linked signs in.
				pins = await Promise.all([createPin(false), createPin(true)]);
			} catch (err) {
				log('warn', `Plex sign-in could not start: ${describe(err)}`);
				if (current()) {
					model.signIn = { status: 'failed' };
					publish();
				}
				return;
			}
			if (!current()) return;
			const phoneUrl = authUrl(pins[1]);
			model.signIn = { status: 'pending', code: pins[0].code, phoneUrl };
			publish();
			if (renewals === 0) host.openOnPhone(phoneUrl);
			const expiresAt = Math.min(pins[0].expiresAt, pins[1].expiresAt);

			while (current() && Date.now() < expiresAt) {
				await sleep(pollInterval);
				if (!current()) return;
				const answers = await Promise.allSettled(pins.map((pin) => checkPin(pin)));
				const token = answers.find(
					(answer): answer is PromiseFulfilledResult<string> => answer.status === 'fulfilled' && !!answer.value
				)?.value;
				if (token) {
					if (!current()) return;
					model.signIn = undefined;
					await auth.signedIn(token);
					return startSession();
				}
				// A PIN that is gone has expired early: get new codes.
				if (answers.some((answer) => answer.status === 'rejected' && (answer.reason as PlexError)?.status === 404)) break;
			}
			if (++renewals > PIN_RENEWALS) {
				if (current()) {
					model.signIn = undefined;
					model.notice = 'The sign-in code expired. Sign in again when you are ready.';
					setPhase('signedOut');
				}
				return;
			}
		}
	}

	function cancelSignIn() {
		signInAttempt++;
		model.signIn = undefined;
		setPhase('signedOut');
	}

	async function signOut(notice?: string) {
		generation++;
		signInAttempt++;
		await auth.signOut();
		await clearRecentSearches();
		continueWatching = [];
		model = emptyModel();
		model.notice = notice;
		setPhase('signedOut');
		publishDashboard();
	}

	// --- servers -------------------------------------------------------------

	async function startSession() {
		const token = auth.accessToken();
		if (!token) return setPhase('signedOut');
		const started = ++generation;
		model.server = undefined;
		setPhase('loadingServers');
		const [account, servers] = await Promise.allSettled([fetchAccount(token), fetchServers(token)]);
		if (started !== generation) return;
		const refused = [account, servers].some(
			(answer) => answer.status === 'rejected' && answer.reason instanceof PlexError && answer.reason.unauthorized
		);
		if (refused) return signOut('Your Plex sign-in has ended. Sign in again to continue.');
		if (account.status === 'fulfilled') model.account = account.value.name;
		if (servers.status === 'rejected') {
			log('warn', `Plex servers could not be loaded: ${describe(servers.reason)}`);
			return setPhase('serversFailed');
		}
		model.servers = servers.value;
		if (servers.value.length === 0) return setPhase('noServers');
		const saved = servers.value.find((entry) => entry.id === auth.savedServerId());
		const pick = saved ?? (servers.value.length === 1 ? servers.value[0] : undefined);
		if (pick) return connectTo(pick);
		setPhase('pickServer');
	}

	async function connectTo(resource: ServerResource) {
		const started = ++generation;
		model.target = resource;
		model.server = undefined;
		setPhase('connecting');
		const server = await connectServer(resource).catch(() => undefined);
		if (started !== generation) return;
		if (!server) {
			log('warn', `No connection to ${resource.name} answered`);
			return setPhase('unreachable');
		}
		await auth.choseServer(resource.id);
		const keep = { account: model.account, servers: model.servers, recent: model.recent };
		model = { ...emptyModel(), ...keep, server, target: resource };
		setPhase('ready');
		void loadLibraries();
		void loadHome();
		void refreshDashboard();
	}

	function waitUntilReady(): Promise<void> {
		if (model.phase === 'ready') return Promise.resolve();
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('Not connected to a Plex server')), READY_TIMEOUT_MS);
			readyWaiters.push(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	// --- loading ---------------------------------------------------------------

	async function loadLibraries() {
		model.librariesFailed = false;
		const result = await load(fetchLibraries);
		if (!result) return;
		if ('value' in result) model.libraries = result.value;
		else model.librariesFailed = true;
		publish();
	}

	async function loadHome() {
		model.hubsFailed = false;
		publish();
		const result = await load(fetchHomeHubs);
		if (!result) return;
		if ('value' in result) model.hubs = result.value;
		else model.hubsFailed = !model.hubs;
		publish();
		publishDashboard();
	}

	async function refreshDashboard() {
		const result = await load(fetchContinueWatching);
		if (result && 'value' in result) continueWatching = result.value;
		publishDashboard();
	}

	function libraryState(key: string): LibraryState {
		let state = model.libraryStates.get(key);
		if (!state) {
			state = { sort: 'title', unwatched: false, items: [], loading: false, failed: false };
			model.libraryStates.set(key, state);
		}
		return state;
	}

	async function loadLibraryPage(key: string) {
		const state = libraryState(key);
		if (state.loading) return;
		if (state.total !== undefined && state.items.length >= Math.min(state.total, LIBRARY_LIMIT)) return;
		state.loading = true;
		state.failed = false;
		publish();
		const { sort, unwatched } = state;
		const start = state.items.length;
		const result = await load((server) =>
			fetchLibraryPage(server, key, { start, size: PAGE_SIZE, sort, unwatched })
		);
		state.loading = false;
		// Dropped when the sort changed meanwhile (a new state replaced this one).
		if (!result || model.libraryStates.get(key) !== state) return;
		if ('value' in result) {
			state.items = [...state.items, ...result.value.items];
			state.total = result.value.total;
		} else {
			state.failed = true;
		}
		publish();
	}

	function resetLibrary(key: string, change: Partial<Pick<LibraryState, 'sort' | 'unwatched'>>) {
		const previous = libraryState(key);
		model.libraryStates.set(key, {
			sort: change.sort ?? previous.sort,
			unwatched: change.unwatched ?? previous.unwatched,
			items: [],
			loading: false,
			failed: false
		});
		void loadLibraryPage(key);
	}

	async function loadItem(key: string) {
		model.failedItems.delete(key);
		publish();
		const result = await load((server) => fetchItem(server, key));
		if (!result) return;
		if ('value' in result) {
			const item = result.value;
			model.items.set(key, item);
			// Opened without knowing what it was: a show or season has its own page.
			const route = currentRoute(model);
			if (route.name === 'movie' && route.key === key) {
				const show =
					item.type === 'show' ? { key } : item.type === 'season' && item.parentKey ? { key: item.parentKey, season: key } : undefined;
				if (show) {
					model.stack = [...model.stack.slice(0, -1), { name: 'show', ...show }];
					loadRoute(currentRoute(model));
				}
			}
		} else {
			model.failedItems.add(key);
		}
		publish();
	}

	async function loadShow(key: string) {
		const state = model.shows.get(key) ?? { failed: false };
		state.failed = false;
		model.shows.set(key, state);
		publish();
		const result = await load((server) =>
			Promise.all([fetchItem(server, key), fetchChildren(server, key), fetchEpisodes(server, key)])
		);
		if (!result) return;
		if ('value' in result) {
			const [show, seasons, episodes] = result.value;
			model.shows.set(key, { show, seasons, episodes, failed: false });
		} else {
			state.failed = true;
		}
		publish();
	}

	/** Loads whatever the current page needs and doesn't have. */
	function loadRoute(route: Route) {
		switch (route.name) {
			case 'home':
				if (!model.hubs) void loadHome();
				return;
			case 'library': {
				const state = libraryState(route.key);
				if (state.items.length === 0) void loadLibraryPage(route.key);
				return;
			}
			case 'movie':
				if (!model.items.has(route.key)) void loadItem(route.key);
				return;
			case 'show':
				if (!model.shows.get(route.key)?.episodes) void loadShow(route.key);
				return;
			case 'search':
			case 'servers':
				return;
		}
	}

	// --- navigation ----------------------------------------------------------

	function navigate(route: Route, mode: 'push' | 'reset' = 'push') {
		model.stack = mode === 'reset' ? [route] : [...model.stack, route];
		loadRoute(route);
		publish();
	}

	function back() {
		if (model.stack.length > 1) model.stack = model.stack.slice(0, -1);
		else model.stack = [{ name: 'home' }];
		loadRoute(currentRoute(model));
		publish();
	}

	/** Opens a movie, show or season from a card. Everything known about it is reused. */
	function open(key: string) {
		const known = findItem(key);
		if (known?.type === 'season' && known.parentKey) {
			return navigate({ name: 'show', key: known.parentKey, season: key });
		}
		if (known?.type === 'show') return navigate({ name: 'show', key });
		if (known?.type === 'episode') return;
		navigate({ name: 'movie', key });
	}

	// Anything on screen that has this key, from whichever list showed it.
	function findItem(key: string): Item | undefined {
		const lists: Item[][] = [
			...(model.hubs ?? []).map((hub) => hub.items),
			...[...model.libraryStates.values()].map((state) => state.items),
			model.search.results ?? [],
			continueWatching
		];
		for (const list of lists) {
			const match = list.find((item) => item.key === key);
			if (match) return match;
		}
		return model.items.get(key) ?? model.shows.get(key)?.show;
	}

	// --- watched state ------------------------------------------------------

	async function markWatched(key: string, watched: boolean) {
		const result = await load((server) => setWatched(server, key, watched));
		if (!result || 'error' in result) return;
		invalidate();
	}

	/** Reloads what shows watch state after it changed: the open page, home and the cards. */
	function invalidate() {
		const route = currentRoute(model);
		model.hubs = undefined;
		for (const key of model.libraryStates.keys()) {
			if (route.name !== 'library' || route.key !== key) model.libraryStates.delete(key);
		}
		if (route.name === 'library') {
			const state = libraryState(route.key);
			resetLibrary(route.key, { sort: state.sort, unwatched: state.unwatched });
		}
		const keepShow = route.name === 'show' ? route.key : undefined;
		const keepItem = route.name === 'movie' ? route.key : undefined;
		for (const key of [...model.shows.keys()]) if (key !== keepShow) model.shows.delete(key);
		for (const key of [...model.items.keys()]) if (key !== keepItem) model.items.delete(key);
		if (keepShow) void loadShow(keepShow);
		if (keepItem) void loadItem(keepItem);
		void loadHome();
		void refreshDashboard();
		if (model.search.text) void runSearch(model.search.text, false);
	}

	// --- search ----------------------------------------------------------------

	function showSearch() {
		if (currentRoute(model).name !== 'search') navigate({ name: 'search' }, 'reset');
	}

	async function runSearch(query: string, remember: boolean) {
		const serial = ++searchSerial;
		model.search = { text: query, failed: false };
		showSearch();
		publish();
		if (remember) {
			await rememberSearch(query);
			model.recent = recentSearches();
		}
		const result = await load((server) => search(server, query));
		if (!result || serial !== searchSerial) return;
		if ('value' in result) model.search = { text: query, results: result.value, failed: false };
		else model.search = { text: query, failed: true };
		publish();
	}

	function onTyping(value: unknown) {
		const query = typeof value === 'string' ? value.trim() : '';
		clearTimeout(typingTimer);
		if (!query) {
			searchSerial++;
			model.search = { text: '', failed: false };
			showSearch();
			return publish();
		}
		if (query.length < 2) return;
		typingTimer = setTimeout(() => void runSearch(query, false), typingDelay);
	}

	function onSubmit(value: unknown) {
		clearTimeout(typingTimer);
		const query = typeof value === 'string' ? value.trim() : '';
		if (query) void runSearch(query, true);
	}

	// --- events ----------------------------------------------------------------

	function retry() {
		switch (model.phase) {
			case 'serversFailed':
			case 'noServers':
				return void startSession();
			case 'unreachable':
				return model.target ? void connectTo(model.target) : void startSession();
			case 'ready':
				break;
			default:
				return;
		}
		const route = currentRoute(model);
		if (!model.libraries) void loadLibraries();
		switch (route.name) {
			case 'home':
				return void loadHome();
			case 'library':
				return void loadLibraryPage(route.key);
			case 'movie':
				return void loadItem(route.key);
			case 'show':
				return void loadShow(route.key);
			case 'search':
				return model.search.text ? void runSearch(model.search.text, false) : undefined;
		}
	}

	function onEvent(eventId: string, value: unknown) {
		const [kind, ...rest] = eventId.split(':');
		const arg = rest.join(':');
		switch (kind) {
			case 'signIn':
				return void startSignIn();
			case 'cancelSignIn':
				return cancelSignIn();
			case 'signOut':
				return void signOut();
			case 'retry':
				return retry();
			case 'servers':
				if (model.phase === 'ready') return navigate({ name: 'servers' }, 'reset');
				return setPhase('pickServer');
			case 'server': {
				const resource = model.servers?.find((entry) => entry.id === arg);
				if (!resource) return;
				if (resource.id === model.server?.id && model.phase === 'ready') return navigate({ name: 'home' }, 'reset');
				return void connectTo(resource);
			}
			case 'back':
				return back();
			case 'nav':
				if (model.phase !== 'ready') return;
				if (arg === 'home') return navigate({ name: 'home' }, 'reset');
				if (arg.startsWith('library:')) return navigate({ name: 'library', key: arg.slice(8) }, 'reset');
				return;
			case 'open':
				return open(arg);
			case 'season': {
				const [show, season] = arg.split(':');
				const route = currentRoute(model);
				if (route.name === 'show' && route.key === show) {
					model.stack = [...model.stack.slice(0, -1), { ...route, season }];
					publish();
				}
				return;
			}
			case 'watched':
			case 'unwatched':
				return void markWatched(arg, kind === 'watched');
			case 'sort': {
				const route = currentRoute(model);
				if (route.name === 'library') resetLibrary(route.key, { sort: arg as LibrarySort });
				return;
			}
			case 'toggleUnwatched': {
				const route = currentRoute(model);
				if (route.name === 'library') {
					resetLibrary(route.key, { unwatched: !libraryState(route.key).unwatched });
				}
				return;
			}
			case 'more':
				return void loadLibraryPage(arg);
			case 'typing':
				return onTyping(value);
			case 'search':
				return onSubmit(value);
			case 'recent': {
				const query = model.recent[Number(arg)];
				if (query) void runSearch(query, true);
				return;
			}
		}
	}

	// --- playback ----------------------------------------------------------------

	async function resolveStream({ sessionId, maxHeight, codecs }: Parameters<NonNullable<AppHandlers['resolveStream']>>[0]) {
		await waitUntilReady();
		const server = model.server!;
		const item = await fetchItem(server, sessionId);
		const plan = planStream(item, { maxHeight, codecs });
		log('info', `Playing ${item.key} ${plan.kind === 'direct' ? 'directly' : 'through the transcoder'}`);
		const stream = await resolvePlan(server, item, plan, `pivi-${randomUUID()}`);
		const startPosition = await resumeFrom(item);
		return startPosition === undefined ? stream : { ...stream, startPosition };
	}

	// Plex keeps the position (viewOffset). What the player reported in this
	// run wins, since the server may not have it yet when an item is reopened.
	const reported = new ProgressStore();
	async function resumeFrom(item: Item): Promise<number | undefined> {
		const local = await reported.get(item.key);
		if (local) return local.watched ? undefined : resumePosition(local.position, local.duration);
		return resumePosition(item.viewOffset, item.duration ?? 0);
	}

	// Writes the player's position back to the server, so continue watching,
	// other Plex clients and the next resume all know it.
	async function onPlaybackProgress(progress: PlaybackProgress) {
		await reported.record(progress);
		if (model.phase !== 'ready' || !model.server) return;
		const { sessionId, state, duration } = progress;
		const position = state === 'ended' ? duration : progress.position;
		try {
			await reportTimeline(model.server, sessionId, state === 'ended' ? 'stopped' : state, position, duration);
		} catch (err) {
			log('warn', `Couldn't report progress: ${describe(err)}`);
			return;
		}
		if (state === 'stopped' || state === 'ended') invalidate();
	}

	// The player asks this when a video played to its end: it counts as
	// watched, and a show goes on with its next episode.
	async function resolveNext({ sessionId }: { sessionId: string }) {
		await waitUntilReady();
		const server = model.server!;
		const item = await fetchItem(server, sessionId);
		await setWatched(server, sessionId, true).catch((err) => log('warn', `Couldn't mark as watched: ${describe(err)}`));
		invalidate();
		if (item.type !== 'episode' || !item.grandparentKey) return {};
		const episodes = await fetchEpisodes(server, item.grandparentKey);
		const index = episodes.findIndex((episode) => episode.key === item.key);
		const next = index >= 0 ? episodes[index + 1] : undefined;
		return next ? { sessionId: next.key } : {};
	}

	// --- handlers ------------------------------------------------------------------

	// Stops whatever is still running (a sign-in being polled, loads in
	// flight), so nothing touches storage once the app is going away.
	function dispose() {
		activated = false;
		generation++;
		signInAttempt++;
		clearTimeout(typingTimer);
	}

	return {
		dispose,
		onShutdown() {
			dispose();
			process.exit(0);
		},
		async onActivate() {
			await auth.loadSession();
			configureClient({ clientId: auth.clientIdentifier(), language: host.locale });
			await loadRecentSearches();
			model.recent = recentSearches();
			activated = true;
			publishDashboard();
			if (auth.isSignedIn()) return startSession();
			setPhase('signedOut');
		},
		onLocale() {
			configureClient({ language: host.locale });
			publish();
		},
		onRefreshDashboard() {
			if (activated && model.phase === 'ready') void refreshDashboard();
		},
		onUiEvent(event) {
			if (event.screenId === SCREEN_ID) onEvent(event.eventId, event.value);
		},
		resolveStream,
		resolveNext,
		onPlaybackProgress
	};
}
