// The windows open at the quit are open at the next launch: those created with `restore: true`, and those
// tabs were moved to (<WindowTabs restore="windows">). The app built with VITE_TABS_SPLIT=0
// VITE_TABS_RETAIN=1 VITE_TABS_MAX=3 VITE_TABS_RESTORE=windows. It opens windows: run it when that's fine.
import { afterAll, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { launch, type AppHandle } from 'kitop/test';
import { tabsFile } from '../../../packages/shell/src/platform/app-files.ts';

type Row = { windowId: number; label: string; visible: boolean; focused: boolean; restore: boolean };
type Bounds = { x: number; y: number; width: number; height: number };
let app: AppHandle;
const start = async () => {
	app = await launch({});
	await app.waitFor(() => !!(globalThis as any).__tabs?.window, { timeout: 60_000 });
};
afterAll(() => app?.close(), 20_000);
const until = async (check: () => Promise<unknown>, what: string, ms = 20_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check().catch(() => false)) return;
		await Bun.sleep(50);
	}
	throw new Error(`timed out: ${what}`);
};
const rows = () => app.platform<Row[]>('window', 'list');
const row = async (label: string) => (await rows()).find((w) => w.label === label);
const labels = async () => (await rows()).map((w) => w.label).sort();
const inWindow = async <T>(label: string, code: string) => app.platform<T>('webview', 'executeJavaScript', { windowId: (await row(label))!.windowId, code });
const boundsOf = async (label: string) => (await app.platform<{ bounds: Bounds }>('window', 'getBounds', { windowId: (await row(label))!.windowId })).bounds;
const create = async (options: { label: string; path: string } & Record<string, unknown>) => {
	await app.platform('window', 'create', { width: 700, height: 500, ...options });
	await until(async () => (await row(options.label))?.visible && (await inWindow(options.label, `location.pathname === '${options.path}'`)), options.label);
};
const near = (a: Bounds, b: Bounds) => (['x', 'y', 'width', 'height'] as const).every((k) => Math.abs(a[k] - b[k]) <= 2);

test('the windows open at the quit, where they were, on their page; not the closed one, nor the one that did not ask', async () => {
	await start();
	await app.eval(`(window.__tabs.closeOthers(window.__tabs.activeId), true)`);
	await create({ label: 'planning', path: '/board', restore: true });
	await create({ label: 'closed', path: '/form', restore: true });
	await create({ label: 'plain', path: '/form' });
	expect([(await row('planning'))!.restore, (await row('plain'))!.restore]).toEqual([true, false]);
	await app.platform('window', 'close', { windowId: (await row('closed'))!.windowId });
	await until(async () => !(await row('closed')), 'closed');

	const planning = { x: 90, y: 110, width: 760, height: 540 };
	const { windowId } = (await row('planning'))!;
	await app.platform('window', 'setPosition', { x: planning.x, y: planning.y, windowId });
	await app.platform('window', 'setSize', { width: planning.width, height: planning.height, windowId });
	await until(() => inWindow('planning', `document.documentElement.hasAttribute('data-desktop-hydrated')`), 'hydrated');
	await inWindow('planning', `(document.body.appendChild(Object.assign(document.createElement('a'), { href: '/calendar' })).click(), true)`);
	await until(() => inWindow('planning', `location.pathname === '/calendar'`), 'its other page');
	await Bun.sleep(1200); // moved, and saved
	const before = await boundsOf('planning');

	// A tab in a window of its own, then a second tab there.
	const report = await app.eval<string>(`window.__tabs.open('/reports?week=last', { reuse: false }).id`);
	await until(() => app.eval(`location.pathname === '/reports'`), 'the report');
	await app.eval(`window.__tabs.detach('${report}').then(() => true)`);
	const moved = (await labels()).find((l) => l.startsWith(`app-${report}`))!;
	await until(() => inWindow(moved, `!!window.__tabs?.retained?.ready && window.__tabs.items.length === 1 && location.pathname === '/reports'`), 'its window');
	expect((await row(moved))!.restore).toBe(true);
	await inWindow(moved, `(window.__tabs.open('/form', { reuse: false }), true)`);
	await until(() => inWindow(moved, `location.pathname === '/form'`), 'its second tab');
	await Bun.sleep(1200);
	const movedAt = await boundsOf(moved);

	// Quit right after a tab is opened, in each window: it's there too.
	await inWindow(moved, `(window.__tabs.open('/calendar', { reuse: false, activate: false }), true)`);
	await app.eval(`(window.__tabs.open('/board', { reuse: false, activate: false }), true)`);
	await app.close();
	await start();
	await until(async () => (await rows()).filter((w) => w.visible).length === 3, 'the three windows');
	expect(await labels()).toEqual(['main', 'planning', moved].sort());
	await until(() => inWindow('planning', `location.pathname === '/calendar'`), 'planning on its page');
	await until(async () => near(await boundsOf('planning'), before), 'planning where it was').catch(async () => expect(await boundsOf('planning')).toEqual(before));
	await until(() => inWindow(moved, `location.pathname === '/form' && window.__tabs?.items.length > 1 && window.__tabs.items[0].path === '/reports?week=last'`), 'its tabs');
	expect(await inWindow(moved, `window.__tabs.items.map((t) => t.path)`)).toEqual(['/reports?week=last', '/form', '/calendar']);
	await until(async () => near(await boundsOf(moved), movedAt), 'where it was').catch(async () => expect(await boundsOf(moved)).toEqual(movedAt));
	expect(await app.eval(`window.__tabs.items.map((t) => t.path)`)).toEqual(['/', '/board']); // the main window has its own

	// Closed by the user, neither is there the time after, nor are the tabs it had saved.
	const saved = join(await app.platform<string>('app', 'getPath', { name: 'userData' }), tabsFile(moved));
	expect(existsSync(saved)).toBe(true);
	await app.platform('window', 'close', { windowId: (await row(moved))!.windowId });
	await until(async () => !existsSync(saved), 'its tabs forgotten');
	await app.close();
	await start();
	await until(() => row('planning'), 'the other one');
	await Bun.sleep(1500);
	expect(await labels()).toEqual(['main', 'planning']);
	await app.platform('window', 'close', { windowId: (await row('planning'))!.windowId });
	await until(async () => !(await row('planning')), 'closed');
}, 180_000);
