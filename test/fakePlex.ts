// A stand-in for plex.tv and one Plex Media Server, so the whole app can be
// driven in tests. The server answers with responses recorded from a real
// Plex Media Server (fixtures/), or, with PLEX_LIVE_URL set (say
// http://127.0.0.1:32400), forwards to that server for real.
import { readFileSync } from 'node:fs';
import { countUiNodes } from '@pivi/sdk/ui';
import { appScreenSchema } from '@pivi/sdk/ui';
import { dashboardContributionSchema } from '@pivi/sdk/dashboard';
import { MAX_SCREEN_NODES } from '@pivi/sdk/limits';
import type { UiNode } from '@pivi/sdk/ui';
import type { HomeCard } from '@pivi/sdk/dashboard';

export const SERVER_URI = 'https://203-0-113-7.0123456789abcdef.plex.direct:443';
export const LAN_URI = 'https://192-168-1-20.0123456789abcdef.plex.direct:32400';
export const ACCOUNT_TOKEN = 'account-token';
export const SERVER_ID = 'b6eacd2912ae21b0b878b553b6a05a6679167bef';

const live = process.env.PLEX_LIVE_URL;

function fixture(name: string): unknown {
	return JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'));
}

// Server paths to fixtures, for the recorded mode.
const ROUTES: [RegExp, string][] = [
	[/^\/library\/sections$/, 'sections'],
	[/^\/library\/sections\/1\/all$/, 'movies'],
	[/^\/library\/sections\/2\/all$/, 'shows'],
	[/^\/library\/metadata\/3\/children$/, 'show-3-children'],
	[/^\/library\/metadata\/3\/allLeaves$/, 'show-3-episodes'],
	[/^\/library\/metadata\/(\d+)$/, 'item'],
	[/^\/hubs$/, 'hubs'],
	[/^\/hubs\/continueWatching$/, 'continue-watching'],
	[/^\/hubs\/search$/, 'search']
];

export type FakePlex = {
	requests: URL[];
	// Set to make the PIN get linked on the next check.
	linkPin(): void;
	// Every connection of the server answers, or none does.
	serverReachable: boolean;
	// plex.tv can't be reached.
	accountOffline: boolean;
	// The account token stops working, as after signing out everywhere.
	revokeToken(): void;
	restore(): void;
};

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function installFakePlex(): FakePlex {
	const original = globalThis.fetch;
	let linked = false;
	let revoked = false;
	let pins = 0;
	const fake: FakePlex = {
		requests: [],
		linkPin: () => (linked = true),
		serverReachable: true,
		accountOffline: false,
		revokeToken: () => (revoked = true),
		restore: () => (globalThis.fetch = original)
	};

	const recorded = (url: URL, token: string | null): Response => {
		if (token !== ACCOUNT_TOKEN || revoked) return new Response('', { status: 401 });
		if (url.pathname === '/identity') return json({ MediaContainer: { machineIdentifier: SERVER_ID } });
		if (['/:/scrobble', '/:/unscrobble', '/:/timeline'].includes(url.pathname)) return new Response('');
		if (url.pathname === '/video/:/transcode/universal/decision') {
			return json({ MediaContainer: { generalDecisionCode: 1001, generalDecisionText: 'Direct play not available; Conversion OK.' } });
		}
		for (const [pattern, name] of ROUTES) {
			const match = pattern.exec(url.pathname);
			if (!match) continue;
			if (name === 'item') {
				try {
					return json(fixture(`${match[1] === '1' || match[1] === '2' ? 'movie' : match[1] === '3' ? 'show' : 'episode'}-${match[1]}`));
				} catch {
					return new Response('', { status: 404 });
				}
			}
			return json(fixture(name));
		}
		return new Response('', { status: 404 });
	};

	globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
		fake.requests.push(url);
		const headers = new Headers(init?.headers);
		const token = headers.get('X-Plex-Token') ?? url.searchParams.get('X-Plex-Token');

		if (url.hostname === 'plex.tv') {
			if (fake.accountOffline) throw new TypeError('fetch failed');
			if (url.pathname === '/api/v2/pins' && init?.method === 'POST') {
				pins++;
				const strong = url.searchParams.get('strong') === 'true';
				return json({ id: pins, code: strong ? 'strongcode123' : 'AB12', expiresIn: 900 }, 201);
			}
			if (url.pathname.startsWith('/api/v2/pins/')) {
				return json({ id: Number(url.pathname.split('/').pop()), authToken: linked ? ACCOUNT_TOKEN : null });
			}
			if (token !== ACCOUNT_TOKEN || revoked) return new Response('', { status: 401 });
			if (url.pathname === '/api/v2/user') return json({ username: 'felix', friendlyName: 'Felix' });
			if (url.pathname === '/api/v2/resources') {
				return json([
					{
						name: 'Basement',
						provides: 'server',
						clientIdentifier: SERVER_ID,
						accessToken: ACCOUNT_TOKEN,
						owned: true,
						connections: [
							{ uri: LAN_URI, address: '192.168.1.20', port: 32400, local: true, relay: false },
							{ uri: SERVER_URI, address: '203.0.113.7', port: 443, local: false, relay: false }
						]
					},
					{ name: 'Phone', provides: 'player', clientIdentifier: 'phone', connections: [] }
				]);
			}
			return new Response('', { status: 404 });
		}

		if (url.origin === new URL(SERVER_URI).origin) {
			if (!fake.serverReachable) throw new TypeError('fetch failed');
			if (live) {
				if (token !== ACCOUNT_TOKEN || revoked) return new Response('', { status: 401 });
				const target = new URL(url.pathname + url.search, live);
				target.searchParams.delete('X-Plex-Token');
				headers.delete('X-Plex-Token');
				return original(target, { ...init, headers });
			}
			return recorded(url, token);
		}
		throw new TypeError(`fetch failed: ${url.hostname} is not part of the fake`);
	}) as typeof fetch;
	return fake;
}

/** A fake pivi host that checks every message the way the real one does. */
export function fakeHost(locale = 'en') {
	const screens: UiNode[] = [];
	const dashboards: HomeCard[][] = [];
	const phoneLinks: string[] = [];
	const logs: string[] = [];
	return {
		locale,
		screens,
		dashboards,
		phoneLinks,
		logs,
		publishScreen(screen: { screenId: string; root: UiNode }) {
			const parsed = appScreenSchema.parse(screen);
			if (countUiNodes(screen.root) > MAX_SCREEN_NODES) throw new Error('Screen has too many nodes');
			screens.push(parsed.root as UiNode);
		},
		publishDashboard(dashboard: { cards: HomeCard[] }) {
			dashboards.push(dashboardContributionSchema.parse(dashboard).cards);
		},
		openOnPhone(url: string) {
			phoneLinks.push(url);
		},
		log(level: string, message: string) {
			logs.push(`[${level}] ${message}`);
		},
		get screen(): UiNode {
			const last = screens.at(-1);
			if (!last) throw new Error('Nothing published yet');
			return last;
		}
	};
}

/** Every node of a tree. */
export function nodes(root: UiNode): UiNode[] {
	const children =
		root.type === 'container' || root.type === 'shelf' ? root.children : root.type === 'list' ? root.items : [];
	return [root, ...children.flatMap(nodes)];
}

/** All text a screen shows, for asserting on it. */
export function textOf(root: UiNode): string {
	return nodes(root)
		.map((node) => {
			if (node.type === 'text') return node.value;
			if (node.type === 'button') return node.label;
			if (node.type === 'mediaCard') return `${node.title} ${node.meta}`;
			if (node.type === 'hero') return `${node.title} ${node.badge ?? ''}`;
			if (node.type === 'shelf') return node.title;
			if (node.type === 'container') return node.title ?? '';
			return '';
		})
		.join('\n');
}

/** The first node matching a predicate. */
export function find<T extends UiNode['type']>(root: UiNode, type: T, test: (node: Extract<UiNode, { type: T }>) => boolean = () => true) {
	return nodes(root).find((node): node is Extract<UiNode, { type: T }> => node.type === type && test(node as Extract<UiNode, { type: T }>));
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until a condition holds, polling. */
export async function until(condition: () => boolean, timeoutMs = 3000) {
	const end = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > end) throw new Error('Timed out waiting');
		await tick(5);
	}
}
