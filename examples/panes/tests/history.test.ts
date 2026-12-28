// `retain: { history: 'tab' }`: each tab goes back and forward in its own pages. The app built with
// VITE_PANES_RETAIN=1 VITE_PANES_HISTORY=tab VITE_PANES_MAX=3.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { launch, type AppHandle } from 'kitop/test';

let app: AppHandle;
const mac = process.platform === 'darwin';
const until = async (check: () => Promise<boolean>, what: string, ms = 8000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check().catch(() => false)) return;
		await Bun.sleep(20);
	}
	throw new Error(`timed out: ${what}`);
};
const inTab = <T>(id: string, code: string) => app.eval<T>(`((el) => ${code})(document.getElementById('app-panel-${id}'))`);
const click = (id: string, selector: string) => inTab(id, `(el.querySelector('${selector}').click(), true)`);
const shown = () => app.eval<string[]>(`[...document.querySelectorAll('[data-sd-retained]:not([hidden])')].map((e) => e.id.replace('app-panel-', ''))`);
/** What a tab's page is, and where its bar says it is. */
const at = (id: string) => inTab<string | null>(id, `el?.querySelector('h1')?.textContent ?? null`);
const reaches = async (id: string, title: string) => {
	await until(async () => (await at(id)) === title, title).catch(async () => {
		throw new Error(`timed out: ${title}, at ${await at(id)}`);
	});
};
const open = async (path: string, title: string, opts: Record<string, unknown> = {}) => {
	const id = await app.eval<string>(`window.__tabs.open(${JSON.stringify(path)}, ${JSON.stringify({ reuse: false, ...opts })}).id`);
	await reaches(id, title);
	await until(async () => (await shown()).includes(id), `${path} shown`);
	return id;
};
const activate = async (id: string) => {
	await app.eval(`(window.__tabs.activate('${id}'), true)`);
	await until(async () => (await shown()).includes(id), 'shown');
};
const api = <T = boolean>(call: string) => app.eval<T>(`window.__tabs.${call}`);
const can = (id: string) => app.eval<boolean[]>(`[window.__tabs.canGoBack('${id}'), window.__tabs.canGoForward('${id}')]`);
const address = () => app.eval<string>('location.pathname + location.search');
const active = () => api<string>('activeId');
/** What a page of this tab would call. */
const router = (id: string, call: string) => app.eval(`(void window.__tabs.retained.get('${id}').router.${call}, true)`);
const state = (id: string) => inTab<string>(id, `el.querySelector('.state').textContent.split(' ').at(-1)`);
/** A page further, by its link. */
const next = async (id: string, title: string) => {
	await click(id, '.next');
	await reaches(id, title);
};

beforeAll(async () => {
	app = await launch(process.env.PANES_APP ? { app: process.env.PANES_APP } : {}); // Windows: built on another system
	await app.waitFor(() => !!(globalThis as any).__tabs?.retained?.ready && !!(globalThis as any).__tabs?.window, { timeout: 60_000 });
}, 90_000);
afterAll(() => app?.close(), 20_000);
beforeEach(async () => {
	await app.eval(`(window.__tabs.open('/', { reuse: false }), window.__tabs.closeOthers(window.__tabs.activeId), true)`);
	await until(async () => (await shown()).length === 1 && (await address()) === '/', 'one tab');
	await app.eval(`(window.__kept = Object.assign(window.__kept ?? {}, { mounted: [], destroyed: [], beats: [], shown: [], navigations: [], cancel: '' }), true)`);
	// WebKit refuses a page's 101st history call in 10 seconds.
	await Bun.sleep(1500);
}, 30_000);

describe('back and forward, in one tab', () => {
	test('never to another tab, and the window has one entry', async () => {
		const entries = await app.eval<number>(`Object.getOwnPropertyDescriptor(History.prototype, 'length').get.call(history)`);
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		const b = await open('/kept/b', 'b');
		await next(b, 'b-next');
		await activate(a);
		await next(a, 'a-next-next');
		expect([await can(a), await can(b)]).toEqual([[true, false], [true, false]]);

		expect(await api('back()')).toBe(true);
		await reaches(a, 'a-next');
		expect([await active(), await address(), await api(`get('${a}').path`)]).toEqual([a, '/kept/a-next', '/kept/a-next']);
		expect(await can(a)).toEqual([true, true]);
		expect(await api('back()')).toBe(true);
		await reaches(a, 'a');
		expect(await can(a)).toEqual([false, true]);
		// Its first page: nothing before, and not another tab's.
		expect(await api('back()')).toBe(false);
		await Bun.sleep(100);
		expect([await active(), await at(a), await at(b)]).toEqual([a, 'a', 'b-next']);
		expect(await api('forward()')).toBe(true);
		await reaches(a, 'a-next');

		// Another tab, by its id: it goes there, the window stays. A hidden page is drawn once shown.
		expect(await api(`back('${b}')`)).toBe(true);
		await until(async () => (await api(`get('${b}').path`)) === '/kept/b', 'its address');
		expect([await active(), await address(), await can(b)]).toEqual([a, '/kept/a-next', [false, true]]);
		await activate(b);
		await reaches(b, 'b');
		expect(await address()).toBe('/kept/b');
		expect(await app.eval<number>(`Object.getOwnPropertyDescriptor(History.prototype, 'length').get.call(history)`)).toBe(entries);
	});

	test('a page gone to after coming back takes the place of those ahead', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await next(a, 'a-next-next');
		await api('back()');
		await reaches(a, 'a-next');
		await click(a, '.late');
		await reaches(a, 'a-next-late');
		expect(await can(a)).toEqual([true, false]);
		await api('back()');
		await reaches(a, 'a-next');
		await api('back()');
		await reaches(a, 'a');
	});

	test("history.back(), go() and length in a page are its tab's", async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await next(a, 'a-next-next');
		const b = await open('/kept/b', 'b', { split: 'right' });
		expect(await active()).toBe(b);
		// From a handler of A's page, B's pane in focus.
		await inTab(a, `(el.querySelector('.count').addEventListener('click', () => { window.__length = history.length; history.go(-2); }, { once: true }), el.querySelector('.count').click(), true)`);
		await reaches(a, 'a');
		expect(await app.eval('window.__length')).toBe(3);
		expect(await at(b)).toBe('b');
		// From nowhere: the tab in focus.
		await activate(b);
		await next(b, 'b-next');
		await app.eval('(history.back(), true)');
		await reaches(b, 'b');
		expect(await at(a)).toBe('a');
	});

	test('its page can cancel it, and it stays where it was', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await app.eval(`(window.__kept.cancel = 'a-next', true)`);
		await api('back()');
		await until(async () => (await app.eval<string[]>('window.__kept.navigations')).includes('a-next before popstate'), 'asked');
		await Bun.sleep(100);
		expect([await at(a), await address(), await can(a)]).toEqual(['a-next', '/kept/a-next', [true, false]]);
		await app.eval(`(window.__kept.cancel = '', true)`);
		await api('back()');
		await reaches(a, 'a');
	});

	test('a shallow entry, a fragment, and where the page was scrolled', async () => {
		const a = await open('/kept/a', 'a');
		await inTab(a, `(el.scrollTop = 400, true)`);
		await Bun.sleep(100);
		await click(a, '.note');
		await until(() => inTab(a, `el.querySelector('.state').textContent.endsWith('noted')`), 'noted');
		await next(a, 'a-next');
		expect(await inTab(a, 'el.scrollTop')).toBe(0);
		await api('back()');
		await reaches(a, 'a');
		await until(() => inTab(a, `el.querySelector('.state').textContent.endsWith('noted')`), 'noted again');
		await until(async () => (await inTab<number>(a, 'el.scrollTop')) === 400, 'scrolled');
		await api('back()');
		await until(() => inTab(a, `el.querySelector('.state').textContent.endsWith('-')`), 'before the note');
		expect(await can(a)).toEqual([false, true]);
	});

	test('twice in a row: each from where the one before ends, whatever the page answers', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await next(a, 'a-next-next');
		expect(await app.eval(`[window.__tabs.back(), window.__tabs.back(), window.__tabs.back()]`)).toEqual([true, true, false]);
		await reaches(a, 'a');
		expect([await address(), await can(a)]).toEqual(['/kept/a', [false, true]]);
		await app.eval(`(window.__tabs.forward(), window.__tabs.forward(), true)`);
		await reaches(a, 'a-next-next');
		// There and back.
		expect(await app.eval(`[window.__tabs.back(), window.__tabs.back(), window.__tabs.forward(), window.__tabs.forward(), window.__tabs.forward()]`)).toEqual([true, true, true, true, false]);
		await Bun.sleep(300);
		await reaches(a, 'a-next-next');
		expect(await can(a)).toEqual([true, false]);
		// Canceled, both: it hasn't moved, and what comes next starts from there.
		await app.eval(`(window.__kept.cancel = 'a-next-next', window.__kept.navigations.length = 0, window.__tabs.back(), window.__tabs.back(), true)`);
		await until(async () => (await app.eval<string[]>('window.__kept.navigations')).filter((n) => n === 'a-next-next before popstate').length === 2, 'asked twice');
		await Bun.sleep(100);
		expect([await at(a), await address(), await can(a)]).toEqual(['a-next-next', '/kept/a-next-next', [true, false]]);
		await app.eval(`(window.__kept.cancel = '', true)`);
		await api('back()');
		await reaches(a, 'a-next');
		await next(a, 'a-next-next');
		await api('back()');
		await reaches(a, 'a-next');
		await api('back()');
		await reaches(a, 'a');
	});

	test('to a page still on its way, then to an entry of the same page: that page, not the one being left', async () => {
		const a = await open('/kept/a?wait=400', 'a');
		await click(a, '.note');
		await until(async () => (await state(a)) === 'noted', 'noted');
		await next(a, 'a-next');
		await api('back()');
		await Bun.sleep(100);
		expect([await at(a), await address()]).toEqual(['a-next', '/kept/a?wait=400']);
		await api('back()');
		await reaches(a, 'a');
		await until(async () => (await state(a)) === '-', 'before the note');
		expect(await can(a)).toEqual([false, true]);
		// Back to the page on screen while the other loads: nothing to load.
		await api('forward()');
		await api('forward()');
		await reaches(a, 'a-next');
		await api('back()');
		await Bun.sleep(50);
		await api('forward()');
		await Bun.sleep(600);
		expect([await at(a), await address(), await can(a)]).toEqual(['a-next', '/kept/a-next', [true, false]]);
	});

	test('a page that sends elsewhere now: its entry goes there too', async () => {
		const a = await open('/kept/once', 'once');
		await next(a, 'once-next');
		await api('back()');
		await reaches(a, 'arrived');
		await until(async () => (await address()) === '/kept/arrived', 'its address');
		expect([await api(`get('${a}').path`), await can(a)]).toEqual(['/kept/arrived', [false, true]]);
		await api('forward()');
		await reaches(a, 'once-next');
		await api('back()');
		await reaches(a, 'arrived');
	});

	test('...while another page loads: the address and the page end at the same one', async () => {
		const a = await open('/kept/once2?to=%2Fkept%2Farrived%3Fwait%3D400', 'once2');
		await next(a, 'once2-next');
		await api('back()');
		await Bun.sleep(150);
		await router(a, 'invalidateAll()'); // over before the page it's sent to
		await reaches(a, 'arrived');
		expect([await address(), await can(a)]).toEqual(['/kept/arrived?wait=400', [false, true]]);
		await api('forward()');
		await reaches(a, 'once2-next');
	});

	test('...while its page comes back from being let go, and the tab goes further back: each entry its own', async () => {
		const a = await open('/kept/a', 'a');
		await router(a, `goto('/kept/once3?wait=300')`);
		await reaches(a, 'once3');
		for (const name of ['b', 'c', 'd']) await open(`/kept/${name}`, name);
		await until(async () => (await at(a)) === null, 'let go');
		await app.eval(`(window.__tabs.activate('${a}'), true)`);
		await Bun.sleep(150);
		expect(await api('back()')).toBe(true);
		await reaches(a, 'a');
		await until(async () => (await address()) === '/kept/a', 'its address');
		expect(await can(a)).toEqual([false, true]);
		await api('forward()');
		await reaches(a, 'arrived');
		expect([await address(), await can(a)]).toEqual(['/kept/arrived', [true, false]]);
	});

	test('another one asked while `onNavigate` is at work: the last one is on screen', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await next(a, 'a-next-next');
		await app.eval(`(window.__kept.hold = [new Promise((done) => (window.__release = done))], window.__kept.navigations.length = 0, true)`);
		await api('back()');
		await until(async () => (await app.eval<string[]>('window.__kept.navigations')).includes('a-next-next on popstate'), 'held');
		await api('back()');
		await reaches(a, 'a');
		await app.eval('(window.__release(), true)');
		await Bun.sleep(200);
		expect([await at(a), await address(), await can(a)]).toEqual(['a', '/kept/a', [false, true]]);
		await api('forward()');
		await reaches(a, 'a-next');
	});

	test('a page in place of a shallow entry: the one it was over comes back', async () => {
		const a = await open('/kept/a', 'a');
		await router(a, `pushState('/kept/photo', { note: 'over' })`);
		await until(async () => (await state(a)) === 'over', 'over it');
		await router(a, `goto('/kept/other', { replace: true })`);
		await reaches(a, 'other');
		await api('back()');
		await reaches(a, 'a');
		expect([await address(), await state(a), await can(a)]).toEqual(['/kept/a', '-', [false, true]]);
		await api('forward()');
		await reaches(a, 'other');
	});

	test('a page gone past before it came: scrolled where it was', async () => {
		const a = await open('/kept/a', 'a');
		await router(a, `goto('/kept/slow?wait=400')`);
		await reaches(a, 'slow');
		await inTab(a, '(el.scrollTop = 400, true)');
		await Bun.sleep(100);
		await next(a, 'slow-next');
		await api('back()');
		await Bun.sleep(100);
		await api('back()');
		await reaches(a, 'a');
		await api('forward()');
		await reaches(a, 'slow');
		await until(async () => (await inTab<number>(a, 'el.scrollTop')) === 400, 'scrolled');
	});

	test('a shallow entry with an address of its own, its page let go: the page it was over', async () => {
		const a = await open('/kept/a', 'a');
		await router(a, `pushState('/kept/photo', { note: 'over' })`);
		await until(async () => (await state(a)) === 'over', 'over it');
		expect([await at(a), await address()]).toEqual(['a', '/kept/photo']);
		await next(a, 'a-next');
		for (const name of ['b', 'c', 'd']) await open(`/kept/${name}`, name);
		await until(async () => (await at(a)) === null, 'let go');
		await api(`back('${a}')`);
		await activate(a);
		await reaches(a, 'a');
		await until(async () => (await state(a)) === 'over', 'over it again');
		expect(await address()).toBe('/kept/photo');
		await api('back()');
		await until(async () => (await state(a)) === '-', 'the page alone');
		expect([await at(a), await address()]).toEqual(['a', '/kept/a']);
	});

	test('it outlives its page (`max`)', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await next(a, 'a-next-next');
		for (const name of ['b', 'c', 'd']) await open(`/kept/${name}`, name);
		await until(async () => (await at(a)) === null, 'let go');
		expect(await can(a)).toEqual([true, false]);
		// Back while it's away: it comes back there.
		expect(await api(`back('${a}')`)).toBe(true);
		await activate(a);
		await reaches(a, 'a-next');
		expect(await can(a)).toEqual([true, true]);
		await api('back()');
		await reaches(a, 'a');
		await api('forward()');
		await reaches(a, 'a-next');
	});

	test('a tab with a view of its own: its own history', async () => {
		const live = await app.eval<string>(`window.__tabs.open('/live').id`);
		await until(async () => (await api<string>('shown')) === live, 'live shown');
		expect(await can(live)).toEqual([false, false]);
		const inView = (code: string) => app.platform<unknown>('view', 'executeJavaScript', { id: `app-${live}`, code });
		await inView(`history.pushState(null, '', '/live?more')`);
		await until(async () => (await can(live))[0]!, 'can go back');
		expect(await api('back()')).toBe(true);
		await until(async () => (await can(live)).join() === 'false,true', 'went back');
		expect(await active()).toBe(live);
		// By more than one, from the window.
		await inView(`(history.pushState(null, '', '/live?1'), history.pushState(null, '', '/live?2'))`);
		await until(async () => (await can(live)).join() === 'true,false', 'two further');
		await app.eval('(history.go(-2), true)');
		await until(async () => (await inView('location.search')) === '', 'both');
		expect(await can(live)).toEqual([false, true]);
	});

	test('a page reloaded keeps its place in it: its entry, its state, those before and ahead', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await next(a, 'a-next-next');
		await api('back()');
		await reaches(a, 'a-next');
		await click(a, '.note');
		await until(async () => (await state(a)) === 'noted', 'the shallow entry');
		await api('back()');
		await until(async () => (await state(a)) === '-', 'the one it is over');
		const loads = () => inTab<string>(a, `el.querySelector('.loads').textContent`);
		const [first, length] = [Number(await loads()), await app.eval(`window.__tabs.retained.get('${a}').history.entries.length`)];
		expect(await api('reload()')).toBe(true);
		expect([await at(a), await loads(), await can(a), await address()]).toEqual(['a-next', String(first + 1), [true, true], '/kept/a-next']);
		await api('forward()');
		await until(async () => (await state(a)) === 'noted', 'the shallow entry');
		expect(await api('reload()')).toBe(true);
		expect([await at(a), await state(a), await loads()]).toEqual(['a-next', 'noted', String(first + 2)]);
		await api('back()');
		await until(async () => (await state(a)) === '-', 'the one it is over');
		await api('back()');
		await reaches(a, 'a');
		expect(await app.eval(`window.__tabs.retained.get('${a}').history.entries.length`)).toBe(length);
		// One that sends elsewhere now: its entry is there, and Back goes where it went.
		await api(`open('/kept/once7?to=/kept/sent')`);
		const b = await active();
		await reaches(b, 'once7');
		await next(b, 'once7-next');
		await api('back()');
		await reaches(b, 'sent');
		expect(await api('reload()')).toBe(true);
		expect([await at(b), await address(), await can(b)]).toEqual(['sent', '/kept/sent', [false, true]]);
	});

	test('a reload of the window keeps it', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await next(a, 'a-next-next');
		await api('back()');
		await reaches(a, 'a-next');
		const b = await open('/kept/b', 'b');
		await next(b, 'b-next');
		await activate(a);
		const reload = async () => {
			await Bun.sleep(500); // the tabs are saved
			await app.eval('(window.__before = true, location.reload(), true)').catch(() => {});
			// At once: its page is there before its router. The window knows its name before it has read its tabs back.
			await until(async () => app.eval<boolean>(`!window.__before && !!window.__tabs?.retained && !!window.__tabs?.window && !!window.__tabs.get('${a}')`), 'reloaded', 20_000);
		};
		await reload();
		await reload();
		const id = await active();
		await reaches(id, 'a-next');
		// The other one hasn't been shown since: its history is there all the same.
		await until(async () => (await can(b)).join() === 'true,false', "the other's");
		expect(await api(`back('${b}')`)).toBe(true);
		expect([await api(`get('${b}').path`), await can(b)]).toEqual(['/kept/b', [false, true]]);
		await activate(b);
		await reaches(b, 'b');
		await api('forward()');
		await reaches(b, 'b-next');
		await activate(id);
		await until(async () => (await can(id)).join() === 'true,true', 'its history');
		await api('back()');
		await reaches(id, 'a');
		await api('forward()');
		await reaches(id, 'a-next');
	}, 40_000);

	test('the window loaded at another address keeps each tab\'s', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		const b = await open('/kept/b', 'b');
		await next(b, 'b-next');
		const load = async (path: string, title: string) => {
			await Bun.sleep(500); // the tabs are saved
			await app.eval(`(window.__before = true, location.assign('${path}'), true)`).catch(() => {});
			await until(async () => app.eval<boolean>(`!window.__before && !!window.__tabs?.retained?.ready && !!window.__tabs.get('${a}') && window.__tabs.active.path === '${path}'`), path, 20_000);
			const id = await active();
			await reaches(id, title);
			return id;
		};
		const c = await load('/kept/c', 'c');
		expect([await can(c), await can(b), await can(a)]).toEqual([[false, false], [true, false], [true, false]]);
		// Its tab: with the pages it had.
		expect(await load('/kept/a-next', 'a-next')).toBe(a);
		expect([await can(a), await can(b)]).toEqual([[true, false], [true, false]]);
		await api('back()');
		await reaches(a, 'a');
		await activate(b);
		await api('back()');
		await reaches(b, 'b');
	}, 60_000);
});

// The gesture as the page hears it, on every system.
test("the app's own `swipe`: over its pane, and its `out:` transition plays over the page that comes", async () => {
	const a = await open('/kept/a', 'a');
	await next(a, 'a-next');
	const b = await open('/kept/b', 'b', { split: 'right' });
	await app.eval('(window.__setOwnSwipe(true), true)');
	const tell = (phase: string, delta: number, time: number) =>
		inTab(a, `(() => { const r = el.getBoundingClientRect(); for (const heard of globalThis[Symbol.for('kitop.bus')].listeners.get('swipe')) heard({ phase: '${phase}', x: r.left + r.width / 2, y: r.top + 200, delta: ${delta}, time: ${time} }); return true; })()`);
	const own = () => app.eval<{ text: string; opacity: number; at: number[]; over: string } | null>(`(() => { const el = document.querySelector('.own-swipe'); if (!el) return null; const box = (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.width].map(Math.round).join(); }; return { text: el.textContent, opacity: +getComputedStyle(el).opacity, at: ['left', 'top'].map((side) => Math.round(el.getBoundingClientRect()[side] - document.getElementById('app-panel-${a}').getBoundingClientRect()[side])), over: box(el.parentElement) === box(document.getElementById('app-panel-${a}')) ? 'its page' : box(el.parentElement) }; })()`);
	await tell('began', 0, 0);
	await tell('moved', 82.5, 100);
	await until(async () => (await own())?.text === `${a} back 0.50`, 'half way');
	expect(await own()).toEqual({ text: `${a} back 0.50`, opacity: 1, at: [await inTab(a, 'Math.round(el.getBoundingClientRect().width / 2)'), 200], over: 'its page' }); // at the pointer
	expect(await app.eval(`document.querySelector('[data-sd-swipe-bubble]')`)).toBe(null);
	await tell('moved', 200, 200);
	await tell('ended', 200, 210);
	await until(async () => ((await own())?.opacity ?? 1) < 1, 'leaving');
	await reaches(a, 'a');
	await until(async () => (await own()) === null, 'gone');
	expect(await active()).toBe(b);
	await tell('began', 0, 1000);
	await tell('moved', -200, 1100);
	await tell('ended', -200, 1110);
	await reaches(a, 'a-next');
	await app.eval('(window.__setOwnSwipe(false), true)');

	// The default one, placed by the app's styles: its middle at the pointer's height, then at the pointer.
	const middle = await inTab<number>(a, 'Math.round(el.getBoundingClientRect().width / 2)');
	const placed = () => app.eval<number[]>(`(() => { const r = document.querySelector('[data-sd-swipe-bubble]').getBoundingClientRect(); const p = document.getElementById('app-panel-${a}').getBoundingClientRect(); return [r.left + r.width / 2 - p.left, r.top + r.height / 2 - p.top].map(Math.round); })()`);
	await app.eval(`(document.head.insertAdjacentHTML('beforeend', '<style id="bubble">[data-sd-swipe-bubble] { top: clamp(28px, var(--sd-swipe-y), 100% - 28px) }</style>'), true)`);
	await tell('began', 0, 2000);
	await tell('moved', 150, 2100);
	await until(async () => !!(await placed()), 'the bubble');
	expect(await placed()).toEqual([32, 200]);
	await app.eval(`(document.getElementById('bubble').textContent = '[data-sd-swipe-bubble] { inset: var(--sd-swipe-y) auto auto var(--sd-swipe-x); margin-left: -20px }', true)`);
	expect(await placed()).toEqual([middle, 200]);
	await app.eval(`(document.getElementById('bubble').remove(), true)`);
	await tell('cancelled', 150, 2110);
});

// The real buttons: the page hears them there, and the web view must not go through its own history.
test.if(process.platform === 'win32')("a mouse's side buttons, on Windows", async () => {
	const { dlopen } = await import('bun:ffi');
	const mouse = dlopen('user32.dll', { SetCursorPos: { args: ['i32', 'i32'], returns: 'i32' }, mouse_event: { args: ['u32', 'i32', 'i32', 'u32', 'usize'], returns: 'void' } }).symbols;
	const a = await open('/kept/a', 'a');
	await next(a, 'a-next');
	const b = await open('/kept/b', 'b', { split: 'right' });
	await next(b, 'b-next');
	// Where the page is on the screen, from a move it hears.
	await app.eval(`(addEventListener('mousemove', (e) => (window.__pointer = [e.clientX, e.clientY])), true)`);
	const { x, y } = (await app.platform<{ bounds: { x: number; y: number } }>('window', 'getBounds')).bounds;
	let nudge = 0;
	await until(async () => {
		mouse.SetCursorPos(x + 300 + (nudge ^= 1), y + 300);
		await Bun.sleep(100);
		return app.eval<boolean>('!!window.__pointer');
	}, 'the pointer over the window');
	const [left, top] = await app.eval<number[]>('window.__pointer');
	const origin = [x + 300 + nudge - left!, y + 300 - top!];
	const press = async (id: string, button: 1 | 2) => {
		const at = await inTab<number[]>(id, `(() => { const r = el.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2].map(Math.round); })()`);
		mouse.SetCursorPos(origin[0]! + at[0]!, origin[1]! + at[1]!);
		await Bun.sleep(150);
		mouse.mouse_event(0x80, 0, 0, button, 0);
		await Bun.sleep(50);
		mouse.mouse_event(0x100, 0, 0, button, 0);
	};
	await press(a, 1);
	await reaches(a, 'a');
	await press(a, 2);
	await reaches(a, 'a-next');
	await Bun.sleep(300);
	expect([await at(b), await can(a), await can(b)]).toEqual(['b-next', [true, false], [true, false]]);
	await press(b, 1);
	await reaches(b, 'b');
	expect(await at(a)).toBe('a-next');
});

// The system's gesture, through the shell's own code (window.testScroll); WebKit on Linux has another.
describe.if(mac)('by hand', () => {
	const center = (id: string) => inTab<{ x: number; y: number }>(id, `(() => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
	/** Two fingers sideways: `dx` points at each of 10 steps, to the right for back. Answers before they're lifted. */
	const fingers = async (id: string, dx: number, more: Record<string, unknown> = {}) => app.platform('window', 'testScroll', { ...(await center(id)), dx, steps: 10, ...more });
	const swipe = () => app.eval<{ tab: string; direction: string; progress: number } | null>(`(() => { const s = window.__tabs.swipe; return s && { tab: s.tab, direction: s.direction, progress: s.progress }; })()`);
	const bubble = () => app.eval<{ side: string; ready: boolean; x: number } | null>(`(() => { const el = document.querySelector('[data-sd-swipe]'); return el && { side: el.dataset.sdSwipe, ready: 'ready' in el.dataset, x: el.getBoundingClientRect().left }; })()`);
	const gone = () => until(async () => (await swipe()) === null && (await bubble()) === null, 'no bubble left');

	test('a swipe goes back, then forward, in the pane under the pointer', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		const b = await open('/kept/b', 'b', { split: 'right' });
		await fingers(a, 20);
		await until(async () => (await swipe())?.progress === 1, 'all the way');
		expect(await swipe()).toEqual({ tab: a, direction: 'back', progress: 1 });
		expect(await bubble()).toEqual({ side: 'back', ready: true, x: await inTab(a, 'el.getBoundingClientRect().left') });
		expect(await at(a)).toBe('a-next'); // not before it's let go
		await reaches(a, 'a');
		expect(await active()).toBe(b);
		await gone();
		await fingers(a, -20);
		await reaches(a, 'a-next');
		await gone();
	});

	test('not far enough, or canceled by the system: nothing goes, the bubble leaves', async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		await fingers(a, 6, { steps: 14 });
		await until(async () => ((await swipe())?.progress ?? 0) > 0.3, 'on its way');
		expect((await swipe())!.progress).toBeLessThan(1);
		await Bun.sleep(250);
		await gone();
		await fingers(a, 20, { cancelled: true });
		await until(async () => (await swipe())?.progress === 1, 'all the way');
		await gone();
		expect(await at(a)).toBe('a-next');
	});

	test('nothing on that side, up or down, or what is under the pointer still scrolls: no swipe', async () => {
		const a = await open('/kept/a', 'a');
		const seen = async (run: () => Promise<unknown>) => {
			await app.eval(`(() => { window.__swiped = false; const look = () => { window.__swiped ||= !!window.__tabs.swipe; window.__look = requestAnimationFrame(look); }; look(); return true; })()`);
			await run();
			await Bun.sleep(350);
			return app.eval<boolean>(`(cancelAnimationFrame(window.__look), window.__swiped)`);
		};
		expect(await seen(() => fingers(a, 20))).toBe(false); // its first page
		await next(a, 'a-next');
		expect(await seen(() => fingers(a, -20))).toBe(false); // nothing ahead
		expect(await seen(() => fingers(a, 12, { dy: -12 }))).toBe(false);
		// A wide board, under the pointer: it scrolls first, and its end isn't a way back with the same fingers.
		await inTab(a, `(el.scrollTop = 0, el.insertAdjacentHTML('afterbegin', '<div class="wide" style="position:absolute;inset:0;overflow-x:auto;z-index:5"><div style="width:5000px;height:100%"></div></div>'), el.querySelector('.wide').scrollLeft = 60, true)`);
		await Bun.sleep(100);
		expect(await seen(() => fingers(a, 20))).toBe(false);
		await until(async () => (await inTab<number>(a, `el.querySelector('.wide').scrollLeft`)) === 0, 'at its start');
		expect(await seen(() => fingers(a, 20))).toBe(true); // at its start already
		await reaches(a, 'a');
		await api('forward()');
		await reaches(a, 'a-next');
		// Its styles, or its own handling, keep the gesture.
		await inTab(a, `(el.insertAdjacentHTML('afterbegin', '<div class="own" style="position:absolute;inset:0;z-index:6;overscroll-behavior-x:contain"></div>'), true)`);
		expect(await seen(() => fingers(a, 20))).toBe(false);
		await inTab(a, `(el.querySelector('.own').style.overscrollBehaviorX = '', el.querySelector('.own').addEventListener('wheel', (e) => e.preventDefault(), { passive: false }), true)`);
		await fingers(a, 20);
		await Bun.sleep(350);
		expect(await at(a)).toBe('a-next');
		// Even if it lets nobody else hear them. Then in a frame, whose events don't come out of it.
		await inTab(a, `(el.querySelector('.own').addEventListener('wheel', (e) => (e.preventDefault(), e.stopImmediatePropagation()), { passive: false, capture: true }), true)`);
		await fingers(a, 20);
		await Bun.sleep(350);
		expect(await at(a)).toBe('a-next');
		await inTab(a, `(el.querySelector('.own').remove(), el.insertAdjacentHTML('afterbegin', '<iframe class="own" style="position:absolute;inset:0;z-index:6;width:100%;height:100%;border:0" srcdoc="<body style=margin:0><div id=in style=height:100vh;overflow-x:auto><div style=width:5000px;height:100%></div></div>"></iframe>'), true)`);
		await until(() => inTab(a, `(() => { const inside = el.querySelector('iframe').contentDocument?.getElementById('in'); if (!inside) return false; inside.scrollLeft = 60; return inside.scrollLeft === 60; })()`), 'the frame');
		expect(await seen(() => fingers(a, 20))).toBe(false);
		await until(() => inTab(a, `el.querySelector('iframe').contentDocument.getElementById('in').scrollLeft === 0`), 'at its start');
		await fingers(a, 20);
		await reaches(a, 'a');
	}, 30_000);

	test("a mouse's side buttons: the tab of the pane under the pointer, else the one in focus", async () => {
		const a = await open('/kept/a', 'a');
		await next(a, 'a-next');
		const b = await open('/kept/b', 'b', { split: 'right' });
		await next(b, 'b-next');
		const press = async (button: number, point: { x: number; y: number }) => app.platform('window', 'testSideButton', { ...point, button });
		expect(await press(3, await center(a))).toBe(true);
		await reaches(a, 'a');
		await press(4, await center(a));
		await reaches(a, 'a-next');
		expect(await at(b)).toBe('b-next');
		await press(3, await app.eval(`(() => { const r = document.querySelector('.sidebar').getBoundingClientRect(); return { x: r.left + 20, y: r.bottom - 20 }; })()`));
		await reaches(b, 'b');
		expect(await at(a)).toBe('a-next');
	});
});
