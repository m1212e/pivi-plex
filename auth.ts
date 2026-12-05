// Sign-in with Plex's PIN flow, the one behind app.plex.tv/link: the TV
// shows a code, the person enters it on their phone, and the app polls the
// PIN until Plex links it to the account. The token lives in the storage
// volume, so the session is per profile and survives restarts.
import { readFile, rm, writeFile } from 'node:fs/promises';
import { storagePath } from '@pivi/sdk/storage';

const FILE = storagePath('plex-auth.json');

export type Tokens = {
	accessToken: string;
	// The media server picked to browse, as its base url and name.
	serverUrl?: string;
	serverName?: string;
};

let tokens: Tokens | undefined;

async function save(next: Tokens | undefined) {
	tokens = next;
	try {
		if (next) await writeFile(FILE, JSON.stringify(next));
		else await rm(FILE, { force: true });
	} catch {
		// Without storage the session just doesn't survive a restart.
	}
}

/** Restores the profile's session, call before anything checks isSignedIn. */
export async function loadSession() {
	try {
		const parsed = JSON.parse(await readFile(FILE, 'utf8')) as Tokens;
		if (typeof parsed.accessToken === 'string') tokens = parsed;
	} catch {
		tokens = undefined;
	}
}

export function isSignedIn(): boolean {
	return !!tokens;
}

export function currentTokens(): Tokens | undefined {
	return tokens;
}

export async function signedIn(accessToken: string) {
	await save({ accessToken });
}

export async function choseServer(baseUrl: string, serverName: string) {
	if (!tokens) return;
	await save({ ...tokens, serverUrl: baseUrl, serverName });
}

export async function signOut() {
	await save(undefined);
}
