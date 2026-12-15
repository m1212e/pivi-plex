// The last searches, kept per profile in the storage volume and offered when
// the search field is empty. Cleared when the account signs out.
import { readJson, storagePath, writeJson, removeFile } from '@pivi/sdk/storage';

const FILE = storagePath('recent-searches.json');
const LIMIT = 8;

let recent: string[] = [];

export async function loadRecentSearches() {
	const parsed = await readJson<unknown>(FILE);
	recent = Array.isArray(parsed)
		? parsed.filter((q): q is string => typeof q === 'string' && q.length > 0).slice(0, LIMIT)
		: [];
}

export function recentSearches(): readonly string[] {
	return recent;
}

export async function rememberSearch(query: string) {
	recent = [query, ...recent.filter((q) => q.toLowerCase() !== query.toLowerCase())].slice(0, LIMIT);
	await writeJson(FILE, recent).catch(() => {});
}

export async function clearRecentSearches() {
	recent = [];
	await removeFile(FILE).catch(() => {});
}
