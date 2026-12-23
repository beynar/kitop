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
let exe = '';
/** A link while the app runs. Elsewhere than on macOS, the system starts the app again with it. */
function follow(link: string) {
	if (mac) open('-a', built, link);
	else Bun.spawn([exe, link], { env: { ...process.env, KITOP_TEST: '' }, stdout: 'ignore', stderr: 'ignore' });
}
const visible = () => app.platform<boolean>('window', 'isVisible', { windowId: 0 });
async function until(what: string, ok: () => Promise<boolean>) {
	for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(50)) if (await ok()) return;
	throw new Error(`not in 10 s: ${what}`);
}

beforeAll(async () => {
	app = await launch({
		timeout: 60_000,
		...(mac ? { connect: (url: string) => open('--env', `KITOP_TEST=${url}`, '-a', built, START) } : { app: built, args: [START] })
	});
	await app.waitFor('#counter');
	if (!mac) exe = await app.platform<string>('app', 'getPath', { name: 'exe' });
});
afterAll(() => app?.close());

test('the link that starts the app waits for the page to listen', async () => {
	expect(await app.eval(heard)).toEqual([START]);
	expect(await app.eval(`[...host.deepLink.urls]`)).toEqual([START]);
	expect(await app.eval(`host.deepLink.getInitialUrls()`)).toEqual([START]);
});

test('a link opened while the app runs reaches the page and the server', async () => {
	await app.eval(`void (window.__next = ${heard})`);
	const event = app.nextEvent<{ urls: string[] }>('openUrls');
	follow(NEXT);
	expect((await event).urls).toEqual([NEXT]);
	expect(await app.eval(`window.__next`)).toEqual([NEXT]);
	expect(await app.eval(`host.deepLink.last`)).toBe(NEXT);
});

test('a link brings the window back when it was hidden or minimized', async () => {
	for (const op of ['hide', 'minimize']) {
		if (op === 'minimize' && process.platform === 'linux') continue; // needs a window manager
		await app.platform('window', op, { windowId: 0 });
		await until(`${op}: off screen`, async () => !(await visible()));
		const event = app.nextEvent<{ urls: string[] }>('openUrls');
		follow(`svelte-notes://after/${op}`);
		expect((await event).urls).toEqual([`svelte-notes://after/${op}`]);
		await until(`${op}: on screen again`, visible);
		expect(await app.eval(heard)).toEqual([`svelte-notes://after/${op}`]); // it waited for the page to listen
	}
});

test('links one right after the other all arrive, as they were written', async () => {
	const links = ['svelte-notes://note/caf%C3%A9%20%23?x=a%26b&y=%22%27#fin', 'svelte-notes:no-host', `svelte-notes://long/${'a'.repeat(1500)}`, 'svelte-notes://note/--flag?-x=1'];
	await app.eval(`void (window.__all = [], window.__off = host.deepLink.onOpen(({ urls }) => window.__all.push(...urls)))`);
	for (const link of links) follow(link);
	await until('four links', async () => (await app.eval<number>(`window.__all.length`)) >= links.length);
	await Bun.sleep(300); // none twice
	const all = await app.eval<string[]>(`(window.__off(), window.__all)`);
	expect(mac ? all : all.sort()).toEqual(mac ? links : links.sort()); // elsewhere each is a process of its own
});

/** Another document: the server renders it, so it's there before its script, and `host` with it. */
async function reload() {
	await app.eval(`void (window.__before = true, setTimeout(() => location.reload()))`);
	await app.waitFor(() => !('__before' in window) && 'host' in window && !!document.querySelector('#counter'));
}

test('a page loaded after the first one asks for the link that started the app', async () => {
	await reload();
	expect(await app.eval(`host.deepLink.getInitialUrls()`)).toEqual([START]);
	expect(await app.eval(`[...host.deepLink.urls]`)).toEqual([]);
});

test('a link nobody heard waits for the next page, and only for it', async () => {
	await reload();
	const event = app.nextEvent<{ urls: string[] }>('openUrls');
	follow('svelte-notes://unheard');
	await event;
	await reload();
	expect(await app.eval(heard)).toEqual(['svelte-notes://unheard']);
	await reload();
	expect(await app.eval(`[...host.deepLink.urls]`)).toEqual([]);
});
