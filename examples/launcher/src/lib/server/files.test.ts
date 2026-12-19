import { expect, test } from 'bun:test';
import { homedir } from 'node:os';
import { rank, score, searchFiles, skipped } from './files.ts';

test('the name starting with the query comes first, then a word of it, then the rest', () => {
	expect(score('Notes.app', 'notes')).toBe(0);
	expect(score('Notebook.app', 'note')).toBe(1);
	expect(score('notes', 'notes')).toBe(0);
	expect(score('notes.md', 'notes')).toBe(0);
	expect(score('my-notes.md', 'notes')).toBe(2);
	expect(score('footnotes.md', 'notes')).toBe(3);
	// A query is text, not a pattern.
	expect(score('x a+b.txt', 'a+b')).toBe(2);
	expect(score('x (1.txt', '(1')).toBe(2);
});

test('hidden files, dependencies, Library and the inside of bundles are left out', () => {
	const home = homedir();
	expect(skipped(`${home}/.config/x`)).toBe(true);
	expect(skipped(`${home}/code/app/node_modules/x/index.js`)).toBe(true);
	expect(skipped(`${home}/Library/Caches/x`)).toBe(true);
	expect(skipped('/Applications/Notes.app/Contents/Info.plist')).toBe(true);
	expect(skipped('/Applications/Notes.app')).toBe(false);
	expect(skipped(`${home}/Documents/notes.md`)).toBe(false);
});

test('ranking: score, then apps first, then the shallower path', () => {
	const home = homedir();
	const paths = [`${home}/a/b/c/footnotes.md`, `${home}/a/b/notes.md`, `${home}/notes.md`, '/System/Applications/Notes.app', `${home}/.hidden/notes.md`];
	expect(rank(paths, 'notes')).toEqual(['/System/Applications/Notes.app', `${home}/notes.md`, `${home}/a/b/notes.md`, `${home}/a/b/c/footnotes.md`]);
});

test.if(process.platform === 'darwin')('for real: Spotlight finds an app that every Mac has', async () => {
	const hits = await searchFiles('Calculator');
	expect(hits[0]).toMatchObject({ name: 'Calculator', kind: 'app' });
	expect(await searchFiles('a')).toEqual([]);
});
