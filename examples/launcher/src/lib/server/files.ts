// File search through Spotlight's index: `mdfind -name` answers in a few milliseconds, with nothing
// to index ourselves. macOS only; elsewhere the search finds nothing.
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import type { Hit } from '#lib/hit.ts';

const HOME = homedir();
const ROOTS = [HOME, '/Applications', '/System/Applications'];
/** Read at most this many paths from mdfind: a short query can match tens of thousands. */
const CANDIDATES = 500;
const RESULTS = 30;

/** What nobody looks for: hidden files, dependencies, Library, and the inside of app bundles. */
export function skipped(path: string): boolean {
	return /\/\.|\/node_modules\/|\/Library\/|\.app\//.test(path);
}

/** Lower is better: the name starts with the query, then a word of it does, then it only contains it. */
export function score(name: string, query: string): number {
	const n = name.toLowerCase();
	const q = query.toLowerCase();
	if (n === q || n.replace(/\.[^.]+$/, '') === q) return 0;
	if (n.startsWith(q)) return 1;
	if (new RegExp(`(^|[\\s._-])${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(n)) return 2;
	return 3;
}

export function rank(paths: string[], query: string): string[] {
	const apps = (p: string) => (p.endsWith('.app') ? 0 : 1);
	const depth = (p: string) => p.split('/').length;
	return paths
		.filter((p) => !skipped(p))
		.map((p) => ({ p, s: score(basename(p), query) }))
		.sort((a, b) => a.s - b.s || apps(a.p) - apps(b.p) || depth(a.p) - depth(b.p) || a.p.localeCompare(b.p))
		.map(({ p }) => p);
}

async function mdfind(query: string): Promise<string[]> {
	const args = ROOTS.flatMap((root) => ['-onlyin', root]);
	const proc = Bun.spawn(['mdfind', ...args, '-name', query], { stdout: 'pipe', stderr: 'ignore' });
	const timer = setTimeout(() => proc.kill(), 2000);
	const paths: string[] = [];
	let rest = '';
	try {
		const decoder = new TextDecoder();
		for await (const chunk of proc.stdout) {
			const lines = (rest + decoder.decode(chunk, { stream: true })).split('\n');
			rest = lines.pop() ?? '';
			paths.push(...lines.filter(Boolean));
			if (paths.length >= CANDIDATES) break;
		}
		if (rest && paths.length < CANDIDATES) paths.push(rest);
	} finally {
		clearTimeout(timer);
		proc.kill();
	}
	return paths;
}

export async function searchFiles(query: string): Promise<Hit[]> {
	const q = query.trim();
	if (q.length < 2 || process.platform !== 'darwin') return [];
	const best = rank(await mdfind(q), q).slice(0, RESULTS);
	return Promise.all(
		best.map(async (path): Promise<Hit> => {
			const folder = path.endsWith('.app') ? false : await stat(path).then((s) => s.isDirectory(), () => false);
			const dir = dirname(path);
			return {
				path,
				name: path.endsWith('.app') ? basename(path, '.app') : basename(path),
				where: dir.startsWith(HOME) ? `~${dir.slice(HOME.length)}` : dir,
				kind: path.endsWith('.app') ? 'app' : folder ? 'folder' : 'file'
			};
		})
	);
}
