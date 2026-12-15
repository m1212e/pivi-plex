// Which of a server's connections the app uses. Plex lists several per server
// (the LAN address, the public one, a relay), all as https on *.plex.direct.
// pivi can only use some of them: its sandbox lets an app reach web ports
// (443) on public addresses only, and the host fetches streams and images
// from public addresses only. So the public port-443 connection is tried
// first, and LAN addresses, which neither side may reach, are left out.
import { probe, type Connection, type ServerResource, type Server } from './api';

// Only names under the manifest's *.plex.direct are reachable at all.
function onPlexDirect(uri: string): boolean {
	try {
		const url = new URL(uri);
		return url.protocol === 'https:' && url.hostname.toLowerCase().endsWith('.plex.direct');
	} catch {
		return false;
	}
}

function portOf(connection: Connection): number {
	try {
		const url = new URL(connection.uri);
		return url.port ? Number(url.port) : 443;
	} catch {
		return connection.port;
	}
}

/** True for loopback, private, link-local and CGNAT addresses, which pivi never fetches from. */
export function isPrivateAddress(address: string): boolean {
	const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address);
	if (v4) {
		const [a, b] = [Number(v4[1]), Number(v4[2])];
		return (
			a === 10 ||
			a === 127 ||
			a === 0 ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 169 && b === 254) ||
			(a === 100 && b >= 64 && b <= 127)
		);
	}
	const v6 = address.toLowerCase();
	return v6 === '::1' || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6);
}

/** The connections worth trying, best first: public on 443, public on another port, relays. */
export function candidates(connections: Connection[]): Connection[] {
	const rank = (connection: Connection) =>
		(connection.relay ? 2 : 0) + (portOf(connection) === 443 ? 0 : 1);
	return connections
		.filter((connection) => onPlexDirect(connection.uri))
		.filter((connection) => !connection.local && !isPrivateAddress(connection.address))
		.sort((a, b) => rank(a) - rank(b));
}

/** Whether the server has a connection pivi can use at all, before trying any. */
export function hasUsableConnection(resource: ServerResource): boolean {
	return candidates(resource.connections).some((connection) => portOf(connection) === 443);
}

/**
 * Tries the candidates at once and takes the best one that answers, or
 * undefined when none does.
 */
export async function connect(
	resource: ServerResource,
	check: (baseUrl: string, token: string) => Promise<boolean> = probe
): Promise<Server | undefined> {
	const list = candidates(resource.connections);
	const answers = await Promise.all(list.map((entry) => check(entry.uri, resource.accessToken)));
	const best = list.find((_, i) => answers[i]);
	return best
		? { id: resource.id, name: resource.name, baseUrl: best.uri, token: resource.accessToken }
		: undefined;
}
