// What the app keeps in the profile's storage volume: the account token, the
// server picked to browse, and this install's client id, which Plex lists
// the device under (so it stays the same across sign-outs). Nothing else
// personal is stored; names and libraries always come from live responses.
import { randomUUID } from 'node:crypto';
import { readJson, removeFile, storagePath, writeJson } from '@pivi/sdk/storage';

const FILE = storagePath('plex-auth.json');
// Written by version 0.1 of the app, which kept the token in its own shape.
const LEGACY_FIELDS = ['serverUrl', 'serverName'] as const;

type Stored = {
	clientId: string;
	accessToken?: string;
	// The picked server, by its client identifier.
	serverId?: string;
};

let stored: Stored = { clientId: randomUUID() };

async function save() {
	try {
		await writeJson(FILE, stored);
	} catch {
		// Without storage the session just doesn't survive a restart.
	}
}

/** Restores the profile's session. Call before anything checks isSignedIn. */
export async function loadSession() {
	try {
		const parsed = await readJson<Partial<Stored> & Record<string, unknown>>(FILE);
		if (parsed && typeof parsed === 'object') {
			const clientId = typeof parsed.clientId === 'string' && parsed.clientId ? parsed.clientId : stored.clientId;
			stored = {
				clientId,
				accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : undefined,
				serverId: typeof parsed.serverId === 'string' ? parsed.serverId : undefined
			};
			if (!parsed.clientId || LEGACY_FIELDS.some((field) => field in parsed)) await save();
			return;
		}
	} catch {
		// Unreadable: start over with a new session.
	}
	await save();
}

export function clientIdentifier(): string {
	return stored.clientId;
}

export function accessToken(): string | undefined {
	return stored.accessToken;
}

export function isSignedIn(): boolean {
	return !!stored.accessToken;
}

export function savedServerId(): string | undefined {
	return stored.serverId;
}

export async function signedIn(token: string) {
	stored = { clientId: stored.clientId, accessToken: token };
	await save();
}

export async function choseServer(serverId: string) {
	if (stored.serverId === serverId) return;
	stored = { ...stored, serverId };
	await save();
}

export async function signOut() {
	stored = { clientId: stored.clientId };
	await save();
}

/** For tests: forget everything, including the client id. */
export async function resetForTests() {
	stored = { clientId: randomUUID() };
	await removeFile(FILE).catch(() => {});
}
