// The same blocking server load in an existing view, a new tab and another pane.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { launch, type AppHandle } from 'kitop/test';

let app: AppHandle;
const view = <T>(tab: string, code: string) => app.platform<T>('view', 'executeJavaScript', { id: `app-${tab}`, code });
const hidden = (tab: string) => app.platform<{ hidden: boolean }>('view', 'getInfo', { id: `app-${tab}` }).then((info) => info.hidden);
const until = async (check: () => Promise<boolean>, what: string) => {
	const end = Date.now() + 15_000;
	while (Date.now() < end) {
		if (await check().catch(() => false)) return;
		await Bun.sleep(30);
	}
	throw new Error(`Timed out waiting for ${what}`);
};
const ready = (tab: string) => until(() => view<boolean>(tab, "document.documentElement.hasAttribute('data-desktop-hydrated')"), 'hydration');
const placeholder = '[data-sd-pane-loading] [data-report-loading]';
const rows = (selector: string) => `[...document.querySelectorAll('${selector} .project')].map((e) => e.getBoundingClientRect().top)`;

beforeAll(async () => {
	app = await launch(process.env.DASHBOARD_BUILT ? {} : { dev: true, env: { VITE_TABS_SPLIT: '1' } });
	await app.waitFor('.app-tabs [role=tab]', { timeout: 30_000 });
}, 60_000);
afterAll(() => app?.close(), 20_000);

test('the closest parent covers monthly reports and the app default covers Overview', async () => {
	const tab = await app.eval<string>("window.__tabs.open('/reports?week=last', { reuse: false }).id");
	try {
		await ready(tab);
		await until(() => view<boolean>(tab, "!!document.querySelector('[data-report=last]')"), 'the initial report');
		await view(tab, "document.querySelector('a[href=\"/reports/month\"]').click(); true");
		await until(() => view<boolean>(tab, "!!document.querySelector('[data-report-loading]')"), 'the parent skeleton');
		expect(await view(tab, "document.querySelector('[data-report-loading] [role=status]').textContent")).toContain('month');
		expect(await view(tab, "!!document.querySelector('[data-app-loading]')")).toBe(false);
		const before = await view<number[]>(tab, rows('[data-report-loading]'));
		await until(() => view<boolean>(tab, "!!document.querySelector('[data-report=month]')"), 'the monthly report');
		expect(await view<number[]>(tab, rows('[data-report]'))).toEqual(before);
		await view(tab, "document.querySelector('a[href=\"/?refresh=1\"]').click(); true");
		await until(() => view<boolean>(tab, "!!document.querySelector('[data-app-loading]')"), 'the app skeleton');
		expect(await view(tab, "!!document.querySelector('[data-report-loading]')")).toBe(false);
		await until(() => view<boolean>(tab, "location.pathname === '/' && !document.querySelector('[data-app-loading]')"), 'Overview');
	} finally {
		await app.eval(`(window.__tabs.close('${tab}'), true)`);
	}
}, 60_000);

test('the active page and new native tabs use the same report skeleton without moving its rows', async () => {
	const tab = await app.eval<string>("window.__tabs.open('/', { reuse: false }).id");
	await ready(tab);
	await app.click('a[href="/reports"]');
	await until(() => view<boolean>(tab, "!!document.querySelector('[data-report-loading]')"), 'the page skeleton');
	const before = await view<number[]>(tab, rows('[data-report-loading]'));
	expect(before).toHaveLength(5);
	expect(await app.eval("!!document.querySelector('[data-kitop-skeleton]')")).toBe(false); // the view draws it
	await until(() => view<boolean>(tab, "!!document.querySelector('[data-report=current]')"), 'the report');
	expect(await view<number[]>(tab, rows('[data-report]'))).toEqual(before);

	// Refresh on the same URL reruns the server load, under the page there already. A fast change of period stays usable.
	const seen = await view<{ skeletons: number; busy: number; same: boolean }>(tab, `new Promise((done) => {
		const report = document.querySelector('[data-report]');
		let skeletons = 0, busy = 0;
		const look = () => { skeletons += document.querySelectorAll('[data-kitop-skeleton]').length; busy += report.ariaBusy === 'true' && report.offsetHeight > 0 ? 1 : 0; };
		const each = setInterval(look, 20);
		document.querySelector('.report > header > div > a').click();
		const over = setInterval(() => busy && report.ariaBusy !== 'true' && (clearInterval(each), clearInterval(over), done({ skeletons, busy, same: document.querySelector('[data-report]') === report })), 20);
	})`);
	expect(seen).toMatchObject({ skeletons: 0, same: true });
	expect(seen.busy).toBeGreaterThan(20); // all along its 1.4 s
	await view(tab, "document.querySelector('a[href=\"/reports?week=last\"]').click(); true");
	await until(() => view<boolean>(tab, "!!document.querySelector('[data-report=last]')"), 'last week');
	expect(await view<number[]>(tab, rows('[data-report]'))).toEqual(before);

	await view(tab, "document.querySelector('.report a[target=_blank]').click(); true");
	await app.waitFor(placeholder);
	const opened = await app.eval<string>('window.__tabs.activeId');
	expect(opened).not.toBe(tab);
	await until(() => hidden(tab), 'the previous view to step aside');
	expect(await app.text('[data-sd-pane-loading] h1')).toBe('Reports');
	const inWindow = await app.eval<number[]>(`${rows(placeholder)}.map((top) => top - document.querySelector('[data-sd-pane-loading]').getBoundingClientRect().top)`);
	expect(inWindow).toEqual(before);
	await until(() => app.eval<boolean>(`window.__tabs.shown === '${opened}' && !document.querySelector('[data-sd-pane-loading]')`), 'the new view to take over');
	await ready(opened);
	expect(await view<number[]>(opened, rows('[data-report]'))).toEqual(before);
	await app.eval(`(window.__tabs.close('${opened}'), true)`);
	await until(async () => !(await hidden(tab)), 'the previous view to return');

	// The loading pane can close before the response, without hiding its neighbour.
	const right = await app.eval<string>("window.__tabs.open('/reports', { split: 'right', reuse: false }).id");
	await app.waitFor(placeholder);
	expect(await hidden(tab)).toBe(false);
	expect(await app.eval("document.querySelectorAll('[data-sd-pane-loading]').length")).toBe(1);
	await app.eval(`(window.__tabs.close('${right}'), true)`);
	await app.waitFor(() => !document.querySelector('[data-sd-pane-loading]'));
	expect(await hidden(tab)).toBe(false);
	await app.eval(`(window.__tabs.close('${tab}'), true)`);
}, 60_000);
