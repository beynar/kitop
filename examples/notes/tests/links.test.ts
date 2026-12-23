// A link of the app's scheme, opened as the system opens it: the one that starts the app, one while it runs,
// and what a page that comes later still knows. On macOS through `open`, so through LaunchServices and AppKit.
// The built app (`bunx --bun vite build` first), no test of the app running: it opens the app's window.
//   bun test --timeout 60000 tests/links.test.ts
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launch, type AppHandle } from 'kitop/test';

const mac = process.platform === 'darwin';
const START = 'svelte-notes://note/start?from=mail#top';
const NEXT = 'svelte-notes://note/next';
const dist = resolve('.desktop/dist');
const built = mac ? join(dist, readdirSync(dist).find((name) => name.endsWith('.app'))!) : process.env.WINDOWS_APP; // Linux: launch() finds it
const heard = `new Promise((resolve) => { const off = host.deepLink.onOpen(({ urls }) => { off(); resolve(urls); }); })`;

function open(...args: string[]) {
	const { exitCode, stderr } = Bun.spawnSync(['/usr/bin/open', ...args]);
	if (exitCode !== 0) throw new Error(`open ${args.join(' ')}: ${stderr}`);
}

let app: AppHandle;
beforeAll(async () => {
	app = await launch({
		timeout: 60_000,
		...(mac ? { connect: (url: string) => open('--env', `KITOP_TEST=${url}`, '-a', built, START) } : { app: built, args: [START] })
	});
	await app.waitFor('#counter');
});
afterAll(() => app?.close());

test('the link that starts the app waits for the page to listen', async () => {
	expect(await app.eval(heard)).toEqual([START]);
	expect(await app.eval(`[...host.deepLink.urls]`)).toEqual([START]);
	expect(await app.eval(`host.deepLink.getInitialUrls()`)).toEqual([START]);
});

test('a link opened while the app runs reaches the page and the server', async () => {
	const exe = mac ? '' : await app.platform<string>('app', 'getPath', { name: 'exe' });
	await app.eval(`void (window.__next = ${heard})`);
	const event = app.nextEvent<{ urls: string[] }>('openUrls');
	if (mac) open('-a', built, NEXT);
	else Bun.spawn([exe, NEXT], { env: { ...process.env, KITOP_TEST: '' }, stdout: 'ignore', stderr: 'ignore' });
	expect((await event).urls).toEqual([NEXT]);
	expect(await app.eval(`window.__next`)).toEqual([NEXT]);
	expect(await app.eval(`host.deepLink.last`)).toBe(NEXT);
});

test('a page loaded after the first one asks for the link that started the app', async () => {
	await app.eval(`void (window.__before = true, setTimeout(() => location.reload()))`);
	// The server renders the page: it's there before its script, and `host` with it.
	await app.waitFor(() => !('__before' in window) && 'host' in window && !!document.querySelector('#counter'));
	expect(await app.eval(`host.deepLink.getInitialUrls()`)).toEqual([START]);
	expect(await app.eval(`[...host.deepLink.urls]`)).toEqual([]);
});
