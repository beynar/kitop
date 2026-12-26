// <WindowTabs retain> without panes: one bar, each tab's page kept in the window, at most three. The app
// built with VITE_TABS_SPLIT=0 VITE_TABS_RETAIN=1 VITE_TABS_MAX=3, or under `vite dev` with RETAIN_DEV=1.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { launch, type AppHandle } from 'kitop/test';

let app: AppHandle;
const dev = process.env.RETAIN_DEV === '1';
const start = async () => {
	app = await launch({ ...(dev && { dev: true }), env: { VITE_TABS_SPLIT: '0', VITE_TABS_RETAIN: '1', VITE_TABS_MAX: '3' } });
	await app.waitFor(() => !!(globalThis as any).__tabs?.retained?.ready && !!(globalThis as any).__tabs?.window, { timeout: 60_000 });
};
const until = async (check: () => Promise<boolean>, what: string, ms = 10_000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check().catch(() => false)) return;
		await Bun.sleep(20);
	}
	throw new Error(`timed out: ${what}`);
};
const panel = (id: string) => `document.getElementById('app-panel-${id}')`;
const inTab = <T>(id: string, code: string) => app.eval<T>(`((el) => ${code})(${panel(id)})`);
const shown = (id: string, selector = '*') => inTab<boolean>(id, `!!el && !el.hidden && !!el.querySelector(${JSON.stringify(selector)})`);
const open = async (path: string, selector: string) => {
	const id = await app.eval<string>(`window.__tabs.open(${JSON.stringify(path)}, { reuse: false }).id`);
	await until(() => shown(id, selector), `${path} shown`);
	return id;
};
/** A press on its tab, as the pointer does it. */
const press = async (id: string, selector = '*') => {
	await app.eval(`(document.getElementById('app-tab-${id}').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 })), true)`);
	await until(() => shown(id, selector), 'back');
};
const requests = () => app.eval<number>(`performance.getEntriesByType('resource').filter((e) => e.name.includes('__data.json')).length`);
/** What scrolls in the layout: every tab's page is in it. */
const scroller = `[...document.querySelectorAll('[data-sd-retained]:not([hidden])')].map((el) => { while (el && !(el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY))) el = el.parentElement; return el; })[0]`;

beforeAll(start, 120_000);
afterAll(() => app?.close(), 20_000);
beforeEach(async () => {
	await app.eval(`(performance.setResourceTimingBufferSize(100000), window.__tabs.open('/', { reuse: false }), window.__tabs.closeOthers(window.__tabs.activeId), true)`);
	await until(() => app.eval<boolean>(`location.pathname === '/' && window.__tabs.items.length === 1 && document.querySelectorAll('[data-sd-retained]').length === 1 && !document.querySelector('[data-app-loading]')`), 'one tab');
}, 20_000);

test('a report that takes 1.4 s: its skeleton once, then nothing loads and nothing is drawn again', async () => {
	const home = await app.eval<string>('window.__tabs.activeId');
	const sidebar = await app.eval(`(window.__sidebar = document.querySelector('a[href="/board"]'), true)`);
	expect(sidebar).toBe(true);
	const report = await app.eval<string>(`window.__tabs.open('/reports').id`);
	await until(() => shown(report, '[data-report-loading]'), 'its skeleton');
	await until(() => shown(report, '[data-report=current]'), 'the report');
	await inTab(report, `(window.__report = el.querySelector('[data-report]'), true)`);
	await press(home);
	expect(await app.eval(`[location.pathname, document.querySelector('a[href="/"]').closest('li, a')?.isConnected]`)).toEqual(['/', true]);

	const before = await requests();
	const back = await app.eval<{ skeletons: number; ms: number; same: boolean; at: string; title: string }>(`new Promise((done) => {
		let skeletons = 0;
		const seen = new MutationObserver(() => (skeletons += document.querySelectorAll('[data-report-loading], [data-app-loading]').length));
		seen.observe(document.body, { childList: true, subtree: true, attributes: true });
		const from = performance.now();
		document.getElementById('app-tab-${report}').dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
		const drawn = () => (${panel(report)}.hidden ? requestAnimationFrame(drawn) : setTimeout(() => (seen.disconnect(), done({ skeletons, ms: performance.now() - from, same: ${panel(report)}.querySelector('[data-report]') === window.__report, at: location.pathname, title: document.title }))));
		requestAnimationFrame(drawn);
	})`);
	expect(back).toMatchObject({ skeletons: 0, same: true, at: '/reports', title: 'Reports' });
	expect(back.ms).toBeLessThan(700); // its load alone takes twice that
	expect(await requests()).toBe(before);
	expect(await app.eval(`document.querySelector('a[href="/board"]') === window.__sidebar`)).toBe(true);
	await until(async () => (await app.platform<string>('window', 'getTitle')) === 'Reports', "the window's title");
}, 30_000);

test("a skeleton has the layout's data in `page`, none of the page beside it, also once its page was let go", async () => {
	const seen = (id: string) => app.eval<[string | null, string[]]>(`(() => {
		const { data } = window.__tabs.retained.pages.find((t) => t.id === '${id}').page;
		return [${panel(id)}.querySelector('[data-report-loading]').getAttribute('lang'), Object.keys(data)];
	})()`);
	await open('/reports?week=last', '[data-report=last]');
	expect(await app.eval<string[]>(`Object.keys(window.__tabs.retained.focused.page.data)`)).toContain('projects');
	const report = await app.eval<string>(`window.__tabs.open('/reports', { reuse: false }).id`);
	await until(() => shown(report, '[data-report-loading]'), 'its skeleton');
	expect(await seen(report)).toEqual(['en', ['locale']]);
	await until(() => shown(report, '[data-report=current]'), 'the report');
	for (const [path, selector] of [['/form', 'input'], ['/calendar', 'button'], ['/board', '[role=tab]']] as const) await open(path, selector);
	expect(await app.eval(`!${panel(report)}`)).toBe(true); // three pages came since
	await press(report, '[data-report-loading]');
	expect(await seen(report)).toEqual(['en', ['locale']]);
	await until(() => shown(report, '[data-report=current]'), 'the report again');
}, 30_000);

test('its query changes: the page stays, with its focus and scroll; another param has its skeleton', async () => {
	const report = await open('/reports', '[data-report=current]');
	// As a filter does: a link here, to have the options of goto().
	const go = (href: string) => inTab(report, `(() => { const a = document.createElement('a'); a.href = ${JSON.stringify(href)}; a.dataset.sveltekitReplacestate = ''; a.dataset.sveltekitReset = 'false'; el.append(a); a.click(); a.remove(); return true; })()`);
	const watch = () => app.eval(`(window.__seen = 0, window.__watch = setInterval(() => (window.__seen += document.querySelectorAll('[data-kitop-skeleton]').length), 20), true)`);
	await inTab(report, `(window.__report = el.querySelector('[data-report]'), window.__focus = el.querySelector('nav a'), window.__focus.focus(), true)`);
	await watch();
	await go('/reports?week=1');
	await until(() => inTab<boolean>(report, `window.__report.ariaBusy === 'true'`), 'its load');
	await Bun.sleep(400); // the skeleton's delay is 100 ms
	expect(await inTab(report, `[window.__report.offsetHeight > 0, document.activeElement === window.__focus]`)).toEqual([true, true]);
	await until(() => app.eval<boolean>(`location.search === '?week=1' && window.__report.ariaBusy !== 'true'`), 'the filter');
	expect(await inTab(report, `[window.__seen, el.querySelector('[data-report]') === window.__report, document.activeElement === window.__focus]`)).toEqual([0, true, true]);

	await go('/reports/month');
	await until(() => shown(report, '[data-report-loading]'), "the month's skeleton");
	// Called back before it's there: the page that didn't leave, at once.
	await go('/reports?week=2');
	await until(() => inTab<boolean>(report, `!el.querySelector('[data-kitop-skeleton]') && window.__report.offsetHeight > 0`), 'the page back');
	await until(() => app.eval<boolean>(`location.search === '?week=2'`), 'the second filter');
	await app.eval(`(clearInterval(window.__watch), true)`);
}, 30_000);

test("a component's own state, what its containers and the layout's are scrolled to: as they were", async () => {
	const form = await open('/form', 'input');
	await inTab(form, `(window.__field = el.querySelector('input:not([type=checkbox]):not([type=radio]):not([type=file])'), window.__field.value = 'typed', true)`);
	const at = await app.eval<number>(`((el) => el ? (el.scrollTop = 150, el.scrollTop) : -1)(${scroller})`);
	expect(at).toBeGreaterThan(0);
	const calendar = await open('/calendar', '[data-slot], button');
	// The layout's scroller is the same element for both: the calendar starts at its own top.
	expect(await app.eval(`((el) => el?.scrollTop ?? 0)(${scroller})`)).toBe(0);
	// Its grid is drawn a little after its first button.
	const grid = `[...el.querySelectorAll('*')].find((e) => e.scrollHeight > e.clientHeight + 100 && /auto|scroll/.test(getComputedStyle(e).overflowY))`;
	await until(() => inTab<boolean>(calendar, `!!${grid}`), 'the calendar\'s grid');
	const inner = await inTab<number>(calendar, `((grid) => (window.__grid = grid, grid ? (grid.scrollTop = 77, grid.scrollTop) : -1))(${grid})`);
	expect(inner).toBe(77);
	await Bun.sleep(100);
	await press(form);
	await until(async () => (await app.eval<number>(`(${scroller})?.scrollTop`)) === at, "the layout's scroll");
	expect(await inTab(form, `[el.contains(window.__field), window.__field.value]`)).toEqual([true, 'typed']);
	await press(calendar);
	await until(() => app.eval<boolean>(`window.__grid.isConnected && window.__grid.scrollTop === 77`), 'the grid as it was');
}, 30_000);

test('two tabs on the board: each on its own', async () => {
	const tabs = `[...el.querySelectorAll('[aria-label=Boards] [role=tab]')]`;
	const selected = (id: string) => inTab<number>(id, `${tabs}.findIndex((t) => t.getAttribute('aria-selected') === 'true')`);
	const one = await open('/board', '[role=tab]');
	const two = await open('/board', '[role=tab]');
	await inTab(two, `(${tabs}[0].click(), true)`);
	await press(one);
	await inTab(one, `(${tabs}[1].click(), true)`);
	await until(async () => (await selected(one)) === 1, 'the other board');
	await press(two);
	expect(await selected(two)).toBe(0);
	await inTab(one, `(${tabs}[0].click(), true)`);
}, 30_000);

test('the sidebar moves the tab in front, and only that one', async () => {
	const report = await open('/reports?week=last', '[data-report=last]');
	const other = await open('/calendar', 'button');
	await app.click('a[href="/form"]');
	await until(() => shown(other, 'input'), 'the form');
	expect(await app.eval(`window.__tabs.items.map((t) => t.path)`)).toEqual(['/', '/reports?week=last', '/form']);
	expect(await inTab(report, `!!el.querySelector('[data-report=last]')`)).toBe(true);
	await app.eval(`(history.back(), true)`);
	await until(() => app.eval<boolean>(`location.pathname === '/calendar'`), 'Back in the tab');
	await app.eval(`(history.back(), true)`);
	await until(() => shown(report), 'Back to the tab before');
	expect(await app.eval('location.pathname + location.search')).toBe('/reports?week=last');
}, 30_000);

test('beyond three pages, the one shown the longest ago goes; it loads again, scrolled where it was', async () => {
	const form = await open('/form', 'input');
	await inTab(form, `(window.__field = el.querySelector('input'), true)`);
	const at = await app.eval<number>(`((el) => (el.scrollTop = 150, el.scrollTop))(${scroller})`);
	expect(at).toBeGreaterThan(0);
	await open('/calendar', 'button');
	await open('/board', '[role=tab]');
	expect(await app.eval(`window.__field.isConnected`)).toBe(true); // the overview went first
	await open('/reports?week=last', '[data-report=last]');
	expect(await app.eval(`[window.__field.isConnected, window.__tabs.items.length, document.querySelectorAll('[data-sd-retained]').length]`)).toEqual([false, 5, 3]);
	await press(form, 'input');
	expect(await inTab(form, `el.querySelector('input') === window.__field`)).toBe(false);
	await until(async () => (await app.eval<number>(`(${scroller})?.scrollTop`)) === at, 'its scroll');
}, 30_000);

test('a kept-alive route has a view of its own beside them', async () => {
	const home = await app.eval<string>('window.__tabs.activeId');
	await inTab(home, `(window.__home = el.firstElementChild, true)`);
	await app.click('a[href="/activity"]');
	await until(() => app.eval<boolean>(`location.pathname === '/activity' && window.__tabs.items.length === 2 && window.__tabs.shown === window.__tabs.activeId`), 'its tab');
	expect(await inTab(home, `el.hidden`)).toBe(true);
	await press(home);
	expect(await inTab(home, `el.firstElementChild === window.__home`)).toBe(true);
	expect(await app.eval('location.pathname')).toBe('/');
}, 30_000);

test('moved to a window of its own: gone from this one, loaded there; the others as they were', async () => {
	const home = await app.eval<string>('window.__tabs.activeId');
	await inTab(home, `(window.__home = el.firstElementChild, true)`);
	const board = await open('/board', '[role=tab]');
	await app.eval(`window.__tabs.detach('${board}').then(() => true)`);
	await until(() => shown(home), 'the other tab');
	expect(await app.eval(`[window.__tabs.items.length, ${panel(home)}.firstElementChild === window.__home, ${panel(board)} === null]`)).toEqual([1, true, true]);
	const windows = await app.platform<{ windowId: number; label: string }[]>('window', 'list');
	const { windowId } = windows.find((w) => w.label.startsWith(`app-${board}`))!;
	const there = <T>(code: string) => app.platform<T>('webview', 'executeJavaScript', { windowId, code });
	await until(() => there<boolean>(`location.pathname === '/board' && !!window.__tabs?.retained?.ready && window.__tabs.items.length === 1 && !!document.querySelector('#app-panel-${board}:not([hidden]) [role=tab]')`), 'its window', 20_000);
	await app.platform('window', 'close', { windowId });
}, 40_000);

test('at the next launch: the tabs, the one in front loaded, the others when shown', async () => {
	await open('/reports?week=last', '[data-report=last]');
	await open('/form', 'input');
	await Bun.sleep(1000); // saved
	await app.close();
	await start();
	await until(() => app.eval<boolean>(`location.pathname === '/form' && window.__tabs.items.length === 3 && !!document.querySelector('[data-sd-retained]:not([hidden]) input')`), 'the tab in front');
	expect(await app.eval(`document.querySelectorAll('[data-sd-retained]').length`)).toBe(1);
	const report = await app.eval<string>(`window.__tabs.items[1].id`);
	await press(report, '[data-report=last]');
}, 120_000);
