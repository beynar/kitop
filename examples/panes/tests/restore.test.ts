// The tabs of the last launch, and what the window is opened for: whose they are (`restore: { key }`), those
// forgotten by the server, an address asked for, a tab opened before they're back. The app built with
// VITE_PANES_RETAIN=1 (VITE_PANES_HISTORY=tab too), without it, or with VITE_PANES_SPLIT=0. It opens windows: run it when that's fine.
import { afterAll, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { launch, type AppHandle } from 'kitop/test';

let app: AppHandle;
let dir: string;
const loaded = `!window.__before && !!window.__tabs?.window && (!window.__tabs.retains || window.__tabs.retained.ready)`;
const start = async (account = '') => {
	app = await launch({ ...(process.env.PANES_APP && { app: process.env.PANES_APP }), env: { PANES_ACCOUNT: account } }); // Windows: built on another system
	await until(() => app.eval<boolean>(loaded), 'launched', 60_000);
	dir = await app.platform<string>('app', 'getPath', { name: 'userData' });
};
afterAll(() => app?.close(), 20_000);
const until = async (check: () => Promise<unknown> | unknown, what: string, ms = 10_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await Promise.resolve().then(check).catch(() => false)) return;
		await Bun.sleep(30);
	}
	throw new Error(`timed out: ${what} (${JSON.stringify(await tabs().catch(() => null))})`);
};
/** The addresses of the tabs, the one in front, the window's; the page it shows. */
const tabs = () =>
	app.eval<{ paths: string[]; front: string; at: string; id: string }>(
		`(({ items, active }) => ({ paths: items.map((t) => t.path), front: active?.path, at: location.pathname, id: active?.id }))(window.__tabs)`,
	);
/** What's in front, on screen. */
const page = () =>
	app.eval<string | null>(`(() => {
		const { active, retained, shown, panes } = window.__tabs;
		if (retained) return document.querySelector('#app-panel-' + active.id + ':not([hidden]) h1')?.textContent ?? null;
		return panes ? (panes.paneOf(active.id)?.shown === active.id ? active.path.split('/').at(-1) : null) : shown === active.id ? document.querySelector('.kept h1')?.textContent : null;
	})()`);
const open = async (path: string) => {
	await app.eval(`(window.__tabs.open('${path}'), true)`);
	await until(async () => (await tabs()).at === path && (await page()) === path.split('/').at(-1), path);
	return (await tabs()).id;
};
const kept = () => readdirSync(dir).filter((file) => file.startsWith('tabs-app'));
const saved = () => JSON.parse(readFileSync(join(dir, 'tabs-app.json'), 'utf8')) as { key?: string; items: { path: string }[] };
const isSaved = async () => until(async () => JSON.stringify(saved().items.map((t) => t.path)) === JSON.stringify((await tabs()).paths), 'saved');
/** Loaded again, at `path` if there's one. */
const load = async (path?: string) => {
	await app.eval(`(window.__before = true, setTimeout(() => ${path ? `location.assign('${path}')` : 'location.reload()'}, 10), true)`);
	await until(() => app.eval<boolean>(loaded), 'loaded', 20_000);
};

/** Loaded again, with a tab opened before the others are back. */
const early = async (...args: unknown[]) => {
	await app.eval(`(sessionStorage.setItem('early', ${JSON.stringify(JSON.stringify(args))}), true)`);
	await load();
};

test('the window loaded at an address: that page is in front, in its tab or a new one, and the others are back', async () => {
	await start();
	await app.eval(`(window.__tabs.closeOthers(window.__tabs.activeId), true)`);
	const [first] = (await tabs()).paths;
	const a = await open('/kept/a');
	await open('/kept/b');
	await isSaved();
	await load('/kept/asked');
	await until(async () => (await tabs()).paths.length === 4 && (await page()) === 'asked', 'the page asked for');
	expect(await tabs()).toMatchObject({ paths: [first, '/kept/a', '/kept/b', '/kept/asked'], front: '/kept/asked', at: '/kept/asked' });
	await isSaved();
	await load('/kept/a');
	await until(async () => (await tabs()).paths.length === 4 && (await page()) === 'a', 'the tab it has');
	expect(await tabs()).toEqual({ paths: [first!, '/kept/a', '/kept/b', '/kept/asked'], front: '/kept/a', at: '/kept/a', id: a });
	await isSaved();
	// Nothing asked: as it was.
	await load();
	await until(async () => (await tabs()).paths.length === 4 && (await page()) === 'a', 'reloaded');
	expect(await tabs()).toMatchObject({ front: '/kept/a', at: '/kept/a', id: a });
	await app.close();
	await start();
	await until(async () => (await tabs()).paths.length === 4 && (await page()) === 'a', 'at the next launch');
	expect(await tabs()).toEqual({ paths: [first!, '/kept/a', '/kept/b', '/kept/asked'], front: '/kept/a', at: '/kept/a', id: a });
}, 120_000);

test('a tab opened before the others are back stays, in front', async () => {
	const { paths } = await tabs();
	await early('/kept/early');
	await until(async () => (await tabs()).paths.length === 5 && (await page()) === 'early', 'the early one');
	expect((await tabs()).paths.toSorted()).toEqual([...paths, '/kept/early'].toSorted());
	await until(async () => (await tabs()).at === '/kept/early', 'its address');
	expect((await tabs()).front).toBe('/kept/early');
	await isSaved();
	// Its page there first: the address stays its, and Back goes to the page the window was loaded at (with a
	// history for each tab, it has nothing before it: Back does nothing).
	await app.eval(`(sessionStorage.setItem('slow', '1'), window.__tabs.closeOthers(window.__tabs.activeId), true)`);
	const a = await open('/kept/a');
	await isSaved();
	await early('/kept/late');
	await until(async () => (await page()) === 'late', 'shown before them');
	expect((await tabs()).paths).toEqual(['/kept/a', '/kept/late']);
	await until(async () => (await tabs()).paths.length === 3, 'the others');
	await Bun.sleep(300);
	expect(await tabs()).toMatchObject({ front: '/kept/late', at: '/kept/late' });
	expect(await page()).toBe('late');
	await app.eval(`(sessionStorage.removeItem('slow'), history.back(), true)`);
	if (await app.eval(`!!window.__tabs.retained?.perTab`)) {
		await Bun.sleep(500);
		expect(await tabs()).toMatchObject({ front: '/kept/late', at: '/kept/late' });
		await app.eval(`(window.__tabs.activate('${a}'), true)`);
	}
	await until(async () => (await tabs()).at === '/kept/a' && (await page()) === 'a', 'Back');
	if (await app.eval(`window.__tabs.retains`)) expect((await tabs()).id).toBe(a);
	await app.eval(`(window.__tabs.activate(window.__tabs.items.find((t) => t.path === '/kept/early').id), true)`);
	await until(async () => (await page()) === 'early', 'the early one again');
	await isSaved();
}, 60_000);

test('a kept-alive route: opened early it has its one tab, unless another is asked for; loaded at, the page asked for', async () => {
	const { paths } = await tabs();
	const now = async (...more: string[]) => {
		await until(async () => (await tabs()).paths.length === paths.length + more.length, more.join());
		expect((await tabs()).paths.toSorted()).toEqual([...paths, ...more].toSorted());
		await isSaved();
	};
	await app.eval(`(window.__tabs.open('/live?room=1'), true)`);
	await now('/live?room=1');
	await app.eval(`(window.__tabs.activate(window.__tabs.items[0].id), true)`);
	await isSaved();
	await Bun.sleep(700);
	await early('/live?room=2');
	await now('/live?room=1');
	expect((await tabs()).front).toBe('/live?room=1');
	await early('/live?room=3', { reuse: false });
	await now('/live?room=1', '/live?room=3');
	expect((await tabs()).front).toBe('/live?room=3');
	await load('/live?room=4');
	await now('/live?room=1', '/live?room=3', '/live?room=4');
	expect((await tabs()).front).toBe('/live?room=4');
	await app.eval(`(window.__tabs.items.filter((t) => t.path.startsWith('/live')).forEach((t) => window.__tabs.close(t.id)), window.__tabs.activate(window.__tabs.items.find((t) => t.path === '/kept/early').id), true)`);
	await until(async () => (await page()) === 'early', 'back to the early one');
	await now();
	await Bun.sleep(700);
}, 90_000);

test("a user's tabs come back to them, not to another", async () => {
	await app.close();
	await start('ann'); // those saved until now are nobody's
	await until(async () => (await page()) === 'early' && (await tabs()).paths.length === 1, 'the page it opened on, alone');
	await until(() => saved().key === 'ann', 'hers');
	const a = await open('/kept/ann');
	await isSaved();
	await app.close();
	await start('ann');
	await until(async () => (await tabs()).paths.length === 2 && (await page()) === 'ann', 'back');
	expect((await tabs()).id).toBe(a);
	// Another one signs in, the window still there.
	await app.eval(`(window.__setAccount('bob'), true)`);
	await until(() => saved().key === 'bob', 'his');
	await until(async () => (await tabs()).paths.length === 1 && (await page()) === 'ann', 'the page it is on, alone');
	expect(kept()).not.toContain('tabs-app.json.bak'); // hers were in it
	await app.close();
	expect(saved()).toMatchObject({ key: 'bob', items: [{ path: '/kept/ann' }] });
	await start('ann');
	await until(async () => (await tabs()).paths.length === 1 && (await page()) === 'ann', 'his are gone');
	await until(() => saved().key === 'ann', 'hers again');
}, 180_000);

test('forgotten when the user signs out: nothing is left, nor saved by the page that has them, nor another window', async () => {
	const windows = () => app.platform<{ label: string }[]>('window', 'list');
	const moved = await open('/kept/private');
	await open('/kept/secret');
	await app.eval(`(void window.__tabs.detach('${moved}'), true)`);
	await until(async () => (await windows()).length === 2, 'its window');
	await until(() => readFileSync(join(dir, 'restore-windows.json'), 'utf8').includes('/kept/private'), 'the window saved');
	await until(() => kept().length > 2, 'its tabs too');
	await isSaved();
	await app.eval(`fetch('/api/sign-out', { method: 'POST' }).then((r) => r.status)`);
	expect(kept()).toEqual([]);
	expect(readdirSync(dir).filter((file) => file.startsWith('restore-windows'))).toEqual([]);
	await open('/kept/after');
	await Bun.sleep(700);
	expect(kept()).toEqual([]);
	// The next one's are saved.
	await app.eval(`(window.__setAccount('bob'), true)`);
	await until(() => saved().key === 'bob', 'his');
	await open('/kept/bob');
	await isSaved();
	// His tab, dragged out: the page made there says someone else is signed in.
	await open('/kept/own');
	await app.eval(`(window.__tabs.update(window.__tabs.activeId, { title: 'His own' }), void window.__tabs.detach(window.__tabs.activeId), true)`);
	const there = async () => (await windows()).at(-1) as { label: string; windowId: number };
	const titles = async () => app.platform<string[] | null>('webview', 'executeJavaScript', { windowId: (await there()).windowId, code: `window.__tabs?.window ? window.__tabs.items.map((t) => t.path + ' ' + t.title) : null` });
	await until(async () => (await windows()).length === 3 && (await titles())?.length === 1, 'its window');
	expect((await titles())![0]).toStartWith('/kept/own');
	expect((await titles())![0]).not.toContain('His own');
	await app.eval(`fetch('/api/sign-out', { method: 'POST' }).then((r) => r.status)`);
	await open('/kept/late');
	await app.close();
	expect(kept()).toEqual([]);
	await start('bob');
	expect(await tabs()).toMatchObject({ paths: ['/'], front: '/', at: '/' });
	await Bun.sleep(1500);
	expect((await windows()).map((w) => w.label)).toEqual(['main']);
}, 120_000);
