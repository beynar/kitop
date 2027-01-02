// <WindowTabs retain split>: the tabs' pages kept in the window, in one web view, under one layout. The app
// built with VITE_PANES_RETAIN=1, or under `vite dev` with RETAIN_DEV=1.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { launch, type AppHandle } from 'kitop/test';

let app: AppHandle;
const dev = process.env.RETAIN_DEV === '1';
const start = async () => {
	app = await launch({ ...(dev && { dev: true }), env: { VITE_PANES_RETAIN: '1' } });
	await app.waitFor(() => !!(globalThis as any).__tabs?.retained?.ready && !!(globalThis as any).__tabs?.window, { timeout: 60_000 });
};
const until = async (check: () => Promise<boolean>, what: string, ms = 8000) => {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (await check().catch(() => false)) return;
		await Bun.sleep(20);
	}
	throw new Error(`timed out: ${what}`);
};
/** In a tab's page: `el` is its panel. */
const inTab = <T>(id: string, code: string) => app.eval<T>(`((el) => ${code})(document.getElementById('app-panel-${id}'))`);
const text = (id: string, selector: string) => inTab<string | null>(id, `el?.querySelector('${selector}')?.textContent ?? null`);
const click = (id: string, selector: string) => inTab(id, `(el.querySelector('${selector}').click(), true)`);
const open = async (path: string, opts: Record<string, unknown> = {}) => {
	const id = await app.eval<string>(`window.__tabs.open(${JSON.stringify(path)}, ${JSON.stringify({ reuse: false, ...opts })}).id`);
	if (opts.background) return id;
	await until(async () => (await text(id, 'h1')) !== null && (await shown()).includes(id), `${path} shown`);
	return id;
};
const activate = async (id: string) => {
	await app.eval(`(window.__tabs.activate('${id}'), true)`);
	await until(async () => (await shown()).includes(id), 'shown');
};
const shown = () => app.eval<string[]>(`[...document.querySelectorAll('[data-sd-retained]:not([hidden])')].map((e) => e.id.replace('app-panel-', ''))`);
const panes = () => app.eval<{ id: string; tabs: string[]; active: string; focused: boolean }[]>(`window.__tabs.panes.panes.map((p) => ({ id: p.id, tabs: [...p.tabs], active: p.active, focused: p.id === window.__tabs.panes.focusedId }))`);
const at = () => app.eval<string>('location.pathname + location.search');
const state = (id: string) => text(id, '.state').then((s) => s?.split(' '));
const kept = <T>(key: string) => app.eval<T>(`window.__kept.${key}`);
const requests = () => app.eval<number>(`performance.getEntriesByType('resource').filter((e) => e.name.includes('__data.json')).length`);
const reset = async () => {
	await app.eval(`(performance.setResourceTimingBufferSize(100000), window.__tabs.open('/', { reuse: false }), window.__tabs.closeOthers(window.__tabs.activeId), true)`);
	await until(async () => (await panes()).length === 1 && (await shown()).length === 1 && (await at()) === '/', 'one tab');
	await app.eval(`(window.__kept = Object.assign(window.__kept ?? {}, { mounted: [], destroyed: [], beats: [], shown: [], navigations: [], cancel: '', unsaved: '' }), window.__setAnswers(), window.__guard = undefined, true)`);
};

beforeAll(start, 90_000);
afterAll(() => app?.close(), 20_000);
// WebKit refuses a page's 101st history call in 10 seconds: each test starts with room for its own.
beforeEach(async () => {
	await until(
		() =>
			app.eval<boolean>(`(() => {
				const g = globalThis;
				if (!g.__historyCalls) {
					g.__historyCalls = [];
					for (const m of ['pushState', 'replaceState']) {
						const call = History.prototype[m];
						History.prototype[m] = function (...args) { g.__historyCalls.push(Date.now()); return call.apply(this, args); };
					}
				}
				g.__historyCalls = g.__historyCalls.filter((t) => Date.now() - t < 10000);
				return g.__historyCalls.length <= 60;
			})()`),
		'room in the history limit',
		11_000,
	);
	await reset();
}, 30_000);

describe('a tab and back', () => {
	test('nothing loads, nothing is mounted again: the same elements, what was typed, counted and scrolled', async () => {
		const layouts = await app.eval<number>('window.__layouts');
		const a = await open('/kept/a?q=1');
		await inTab(a, `(window.__a = el.querySelector('.text'), window.__a.value = 'typed', el.querySelector('.count').click(), el.querySelector('.count').click(), el.querySelector('.box').scrollTop = 321, el.scrollTop = 200, true)`);
		await Bun.sleep(100);
		await inTab(a, `(window.__a.focus({ preventScroll: true }), window.__a.setSelectionRange(1, 3), true)`);
		const b = await open('/kept/b');
		expect(await at()).toBe('/kept/b');
		const before = await requests();
		await activate(a);
		await until(() => inTab(a, `document.activeElement === window.__a`), 'the focus back', 3000).catch(() => {});
		expect(await inTab(a, `({ same: el.querySelector('.text') === window.__a, typed: window.__a.value, selection: [window.__a.selectionStart, window.__a.selectionEnd], focused: document.activeElement === window.__a, count: el.querySelector('.count').textContent, box: el.querySelector('.box').scrollTop, page: el.scrollTop, loads: el.querySelector('.loads').textContent })`)).toMatchObject({ same: true, typed: 'typed', selection: [1, 3], focused: true, count: '2', box: 321, page: 200 });
		expect(await requests()).toBe(before);
		expect(await kept('mounted')).toEqual(['a', 'b']);
		expect(await app.eval('window.__layouts')).toBe(layouts);
		// The window's address, `page`, title and sidebar are its.
		expect([await at(), await app.eval('window.__pageUrl()'), await app.eval('document.title')]).toEqual(['/kept/a?q=1', '/kept/a', 'Kept a']);
		expect(await text(b, '.state')).toStartWith('/kept/b b b b');
	});

	test('two tabs at one address are two pages; one navigates, the other stays', async () => {
		const a = await open('/kept/same');
		await click(a, '.count');
		const b = await open('/kept/same');
		expect([await text(a, '.count'), await text(b, '.count')]).toEqual(['1', '0']);
		await click(b, '.next');
		await until(async () => (await text(b, 'h1')) === 'same-next', 'the link');
		expect([(await state(a))![0], (await state(b))![0], await at()]).toEqual(['/kept/same', '/kept/same-next', '/kept/same-next']);
		expect(await text(a, '.navigations')).toBe('1');
	});

	test("hidden: the page doesn't see the address of the tab on screen, its effects wait, its keys and its styles are off", async () => {
		const a = await open('/kept/a');
		const b = await open('/kept/b');
		expect(await inTab(a, `[el.hidden, el.querySelector('.state').textContent.split(' ')[0], el.querySelector('.address').textContent, el.querySelector('.module').textContent]`)).toEqual([true, '/kept/a', '/kept/a', '/kept/a']);
		await app.eval(`(window.__kept.beats = [], window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' })), window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k' })), true)`);
		await until(async () => (await text(b, '.keys')) === '2', 'its keys');
		expect(await inTab(a, `el.querySelector('.keys').textContent`)).toBe('0');
		expect(await kept('shown')).toContain('a false false');
		expect(await app.eval(`[...document.querySelectorAll('style[data-kept]')].map((s) => s.dataset.kept + ' ' + s.media)`)).toEqual(['a not all', 'b ']);
		// What it moved to <body> is out of the way, and its ids don't answer for the page on screen.
		expect(await app.eval(`[getComputedStyle(document.querySelector('.moved-a')).display, getComputedStyle(document.querySelector('.moved-b')).display !== 'none', document.querySelectorAll('#field').length]`)).toEqual(['none', true, 1]);
		await activate(a);
		await Bun.sleep(50);
		expect(await app.eval(`[getComputedStyle(document.querySelector('.moved-a')).display !== 'none', document.querySelector('style[data-kept=a]').hasAttribute('media'), document.querySelectorAll('#field').length]`)).toEqual([true, false, 1]);
		expect(await inTab(a, `el.querySelector('#field') === el.querySelector('.text')`)).toBe(true);
	});

	test("a modal dialog goes and comes back with its tab, and its page hears nothing of it", async () => {
		const a = await open('/kept/a');
		await click(a, '.open');
		const b = await open('/kept/b');
		// Not inert: the dialog no longer holds the window.
		expect(await app.eval(`document.querySelectorAll(':modal').length`)).toBe(0);
		await inTab(b, `(el.querySelector('.text').focus(), true)`);
		expect(await inTab(b, `document.activeElement === el.querySelector('.text')`)).toBe(true);
		await activate(a);
		await Bun.sleep(150);
		expect(await inTab(a, `[el.querySelector('dialog').matches(':modal'), el.querySelector('.closed').textContent]`)).toEqual([true, '0']);
		await inTab(a, `(el.querySelector('dialog').close(), true)`);
		await until(async () => (await text(a, '.closed')) === '1', 'its own close');
	});

	test('a link in what a page moved to <body> moves its tab', async () => {
		const a = await open('/kept/a');
		await app.eval(`(document.querySelector('.moved-a a').click(), true)`);
		await until(async () => (await text(a, 'h1')) === 'a-moved', 'the link');
	});

	test('the context the layout gives is read by every page, with its latest data', async () => {
		const a = await open('/kept/a');
		const b = await open('/kept/b');
		const load = Number((await text(b, '.greeting'))!.split(' ').at(-1));
		await app.eval(`window.__invalidateAll().then(() => true)`);
		await until(async () => (await text(b, '.greeting')) === `Hello from the layout, load ${load + 1}`, 'the layout loaded once');
		await activate(a);
		await Bun.sleep(300);
		expect(await text(a, '.greeting')).toBe(`Hello from the layout, load ${load + 1}`);
	});

	test('invalidated while hidden: back at once as it was, then its data is new, without being mounted again', async () => {
		const a = await open('/kept/a');
		const first = Number(await text(a, '.loads'));
		await inTab(a, `(el.querySelector('.text').value = 'mine', true)`);
		const b = await open('/kept/b');
		const other = Number(await text(b, '.loads'));
		await app.eval(`window.__invalidate('kept:data').then(() => true)`);
		expect([Number(await text(a, '.loads')), Number(await text(b, '.loads'))]).toEqual([first, other + 1]);
		await activate(a);
		await until(async () => Number(await text(a, '.loads')) === first + 1, 'its data');
		expect(await inTab(a, `el.querySelector('.text').value`)).toBe('mine');
		expect(await kept('mounted')).toEqual(['a', 'b']);
		expect(await text(b, '.loads')).toBe(String(other + 1));
	});

	test("a stylesheet put once for the window stays in effect for the other tabs' pages: its first one hidden, then closed", async () => {
		const colors = (id: string) => inTab<string[]>(id, `['.route', '.card', '.injected'].map((s) => el.querySelector(s) && getComputedStyle(el.querySelector(s)).color)`);
		const styled = ['rgb(10, 20, 30)', 'rgb(40, 50, 60)', 'rgb(70, 80, 90)'];
		const drawn = (id: string) => until(async () => (await text(id, '.card')) !== null, 'the component loaded on demand');
		// From a link in a page, preloaded as it's pressed: the sheets come while its tab's code runs.
		const a = await open('/kept/a');
		await inTab(a, `(el.querySelector('.cards').dispatchEvent(new MouseEvent('mousedown', { bubbles: true })), el.querySelector('.cards').click(), true)`);
		await drawn(a);
		await until(async () => (await colors(a)).join() === styled.join(), 'its styles');
		await click(a, '.mark');
		const b = await open('/cards/b');
		await drawn(b);
		expect(await colors(b)).toEqual(styled);
		// What an element was put before isn't the page's: here, the whole app.
		expect(await inTab(b, 'el.getClientRects().length')).toBe(1);
		await app.eval(`(window.__tabs.close('${a}'), true)`);
		await until(async () => (await app.eval(`document.getElementById('app-panel-${a}')`)) === null, 'closed');
		expect(await colors(b)).toEqual(styled);
		// What the closed page leaves in <body> isn't its own any more.
		await until(() => app.eval<boolean>(`(getComputedStyle(document.getElementById('once')).display !== 'none')`), 'the element left in <body>');
		const c = await open('/cards/c');
		await drawn(c);
		expect(await colors(c)).toEqual(styled);
	});

	test('closed, a page is gone for good', async () => {
		const a = await open('/kept/a');
		const b = await open('/kept/b');
		await app.eval(`(window.__tabs.close('${a}'), true)`);
		await until(async () => (await kept<string[]>('destroyed')).includes('a'), 'destroyed');
		expect(await app.eval(`[!!document.getElementById('app-panel-${a}'), !!document.querySelector('.moved-a'), !!document.querySelector('style[data-kept=a]')]`)).toEqual([false, false, false]);
		await app.eval(`(window.__tabs.close('${b}'), true)`);
		await until(async () => (await kept<string[]>('destroyed')).includes('b'), 'destroyed too');
		// ⇧⌘T: the tab, its page loaded again.
		const back = await app.eval<string>(`window.__tabs.reopen().id`);
		await until(async () => (await text(back, 'h1')) === 'b', 'reopened');
	});

	test("a form's answer that comes once its tab is closed moves no other tab", async () => {
		const b = await open('/kept/b');
		const answers = () => app.eval<number>(`performance.getEntriesByType('resource').filter((e) => e.initiatorType === 'fetch' && new URL(e.name).pathname === '/kept/a').length`);
		// What enhance does by itself, then with a callback of the page's.
		for (const form of ['.sent', '.own']) {
			for (const to of ['/kept/c', '']) {
				const a = await open('/kept/a');
				await inTab(a, `(el.querySelector('${form}').insertAdjacentHTML('beforeend', '<input type="hidden" name="wait" value="400"><input type="hidden" name="to" value="${to}">'), true)`);
				const [before, loads] = [await answers(), await text(b, '.loads')];
				await click(a, `${form} button`);
				await Bun.sleep(50);
				await app.eval(`(window.__tabs.close('${a}'), true)`);
				await until(async () => (await shown()).join() === b, 'the other tab');
				await until(async () => (await answers()) > before, 'the answer');
				await Bun.sleep(300);
				expect([form, to, await at(), (await state(b))![0], (await state(b))![5], await text(b, '.loads')]).toEqual([form, to, '/kept/b', '/kept/b', '-', loads]);
			}
		}
		// Still open, but not in front: it moves, alone.
		const a = await open('/kept/a');
		await inTab(a, `(el.querySelector('.sent').insertAdjacentHTML('beforeend', '<input type="hidden" name="wait" value="400"><input type="hidden" name="to" value="/kept/c">'), true)`);
		await click(a, '.sent button');
		await activate(b);
		await until(() => app.eval<boolean>(`window.__tabs.get('${a}').path === '/kept/c'`), 'moved behind');
		expect([await at(), (await state(b))![0]]).toEqual(['/kept/b', '/kept/b']);
		await activate(a);
		await until(async () => (await text(a, 'h1')) === 'c' && (await at()) === '/kept/c', 'its page');
	});

	test('another account: every page kept for the one before is destroyed', async () => {
		await open('/kept/a');
		await open('/kept/b');
		await app.eval(`(window.__old = window.__tabs, window.__setAccount('bob' + Date.now()), true)`);
		await until(async () => (await kept<string[]>('destroyed')).sort().join() === 'a,b', 'both destroyed');
		await app.waitFor(() => (globalThis as any).__tabs !== (globalThis as any).__old && !!(globalThis as any).__tabs?.retained?.ready);
		expect(await app.eval(`document.querySelectorAll('[data-sd-retained]').length`)).toBe(1);
		const c = await open('/kept/c');
		expect((await state(c))![0]).toBe('/kept/c');
	});
});

describe('the history', () => {
	test('Back and Forward: in a tab, and from a tab to another', async () => {
		const a = await open('/kept/a');
		await click(a, '.next');
		await until(async () => (await text(a, 'h1')) === 'a-next', 'the link');
		const b = await open('/kept/b');
		await click(b, '.count');
		const before = await requests();
		await app.eval('(history.back(), true)');
		await until(async () => (await at()) === '/kept/a-next' && (await shown())[0] === a, 'Back to the other tab');
		expect(await requests()).toBe(before);
		await app.eval('(history.back(), true)');
		await until(async () => (await text(a, 'h1')) === 'a' && (await at()) === '/kept/a', 'Back in it');
		await app.eval('(history.go(2), true)');
		await until(async () => (await at()) === '/kept/b' && (await shown())[0] === b, 'Forward, two at once');
		expect(await text(b, '.count')).toBe('1');
	});

	test("goto()'s options: a state, shallow; a redirect; an error", async () => {
		const a = await open('/kept/a');
		await click(a, '.count');
		await click(a, '.note');
		await until(async () => (await state(a))!.at(-1) === 'noted', 'the state');
		const b = await open('/kept/moved');
		expect([await text(b, 'h1'), await at()]).toEqual(['arrived', '/kept/arrived']);
		await app.eval('(history.back(), true)');
		await until(async () => (await shown())[0] === a, 'back');
		expect([(await state(a))!.at(-1), await text(a, '.count')]).toEqual(['noted', '1']);
		await app.eval('(history.back(), true)');
		await until(async () => (await state(a))!.at(-1) === '-', 'its state gone');
		expect(await text(a, '.count')).toBe('1');
		// The error is in its tab; the others are as they were.
		const c = await open('/kept/broken');
		expect(await text(c, 'h1')).toBe('500');
		expect(await app.eval(`document.querySelectorAll('nav.sidebar').length`)).toBe(1);
		await activate(a);
		expect(await text(a, '.count')).toBe('1');
	});

	test('tabs clicked one after the other while they load: the last one wins, the others are ready behind', async () => {
		const ids = await app.eval<string[]>(`['x', 'y', 'z'].map((n, i) => window.__tabs.open('/kept/' + n + '?wait=' + (400 - i * 100), { reuse: false }).id)`);
		await until(async () => (await shown())[0] === ids[2] && (await text(ids[2]!, 'h1')) === 'z', 'the last one');
		await Bun.sleep(500);
		expect([await shown(), await at()]).toEqual([[ids[2]!], '/kept/z?wait=200']);
		expect([await text(ids[0]!, 'h1'), await text(ids[1]!, 'h1')]).toEqual(['x', 'y']);
		// A tab left in the middle of a navigation: it goes on, and the window doesn't move.
		await app.eval(`(document.getElementById('app-panel-${ids[2]}').querySelector('.next').click(), true)`);
		await activate(ids[0]!);
		await until(() => app.eval(`window.__tabs.get('${ids[2]}').path === '/kept/z-next'`), 'it arrived');
		expect([await shown(), (await at()).split('?')[0]]).toEqual([[ids[0]!], '/kept/x']);
		await activate(ids[2]!);
		expect([await text(ids[2]!, 'h1'), await at()]).toEqual(['z-next', '/kept/z-next']);
	});
});

test('beforeNavigate, onNavigate, afterNavigate: the page of the tab that navigates, no other; all of them before the window goes', async () => {
	const a = await open('/kept/a');
	const b = await open('/kept/b');
	await activate(a);
	await activate(b);
	await app.eval(`(window.__kept.navigations = [], true)`);
	await click(b, '.next');
	await until(async () => (await text(b, 'h1')) === 'b-next', 'the link');
	expect(await kept('navigations')).toEqual(['b before link', 'b on link', 'b-next after link']);
	// The page says no: the tab stays, and its address.
	await app.eval(`(window.__kept.cancel = 'b-next', true)`);
	await click(b, '.next');
	await Bun.sleep(200);
	expect([await text(b, 'h1'), await at()]).toEqual(['b-next', '/kept/b-next']);
	// A hidden page can hold the window too, as a browser's background tab does.
	await app.eval(`(window.__kept.cancel = 'a', window.__kept.navigations = [], true)`);
	expect(await app.eval(`window.dispatchEvent(new Event('beforeunload', { cancelable: true }))`)).toBe(false);
	expect((await kept<string[]>('navigations')).sort()).toEqual(['a before leave', 'b-next before leave']);
});

describe('a page reloaded', () => {
	const reload = (id = '') => app.eval<boolean>(`window.__tabs.reload(${id && `'${id}'`})`);
	/** What each frame shows until `stop()`, without the same twice in a row. `el(id)` is a tab's panel. */
	const watch = (code: string) =>
		app.eval(`(() => {
			const el = (id) => document.getElementById('app-panel-' + id), say = (id, s) => el(id)?.querySelector(s)?.textContent;
			const seen = [];
			let on = true;
			const frame = () => {
				if (!on) return;
				const now = JSON.stringify(${code});
				if (seen.at(-1) !== now) seen.push(now);
				requestAnimationFrame(frame);
			};
			frame();
			window.__stop = () => ((on = false), seen.map((s) => JSON.parse(s)));
			return true;
		})()`);
	const stop = () => app.eval<unknown[][]>('window.__stop()');

	test('made again at its address, its loads run; the one on screen stays until then, and it is where it was scrolled; nothing else moves', async () => {
		const a = await open('/kept/again?wait=300');
		const b = await open('/kept/b', { split: 'right' });
		await until(async () => (await shown()).length === 2, 'both');
		await inTab(b, `(window.__b = el.querySelector('.text'), window.__b.value = 'typed', true)`);
		await activate(a);
		await inTab(a, `(window.__a = el.querySelector('.text'), window.__a.focus({ preventScroll: true }), el.querySelector('.count').click(), el.querySelector('.box').scrollTop = 321, el.scrollTop = 200, true)`);
		await Bun.sleep(100);
		const [layouts, before, entries] = [await app.eval('window.__layouts'), await requests(), await app.eval('history.length')];
		await app.eval(`(window.__kept.navigations = [], true)`);
		await watch(`[say('${a}', '.loads'), say('${a}', '.count'), el('${a}').querySelector('.box')?.scrollTop, el('${a}').scrollTop, document.title]`);
		const over = app.eval<boolean>(`window.__over = window.__tabs.reload()`);
		await until(async () => (await text(a, '.going')) === 'enter', 'on its way');
		expect([await app.eval('window.__navigating()'), await text(b, '.going')]).toEqual(['enter', '-']);
		expect(await over).toBe(true);
		await Bun.sleep(100);
		expect(await stop()).toEqual([['1', '1', 321, 200, 'Kept again'], ['2', '0', 321, 200, 'Kept again']]);
		expect([await text(a, '.going'), await app.eval('window.__navigating()')]).toEqual(['-', null]);
		// One load, its own; the layout's didn't run.
		expect([await requests(), await app.eval('window.__layouts'), await text(a, '.greeting')]).toEqual([before + 1, layouts, await text(b, '.greeting')]);
		expect([await at(), await app.eval('history.length')]).toEqual(['/kept/again?wait=300', entries]);
		expect([await kept('mounted'), await kept('destroyed'), await kept('navigations')]).toEqual([['again', 'b', 'again'], ['again'], ['again before leave', 'again after enter']]);
		expect(await app.eval(`[window.__a.isConnected, window.__b.isConnected, window.__b.value]`)).toEqual([false, true, 'typed']);
		// A pane that isn't in focus.
		expect(await reload(b)).toBe(true);
		expect([await at(), await app.eval('window.__tabs.activeId'), await kept('destroyed'), await inTab(b, `el.querySelector('.text').value`)]).toEqual(['/kept/again?wait=300', a, ['again', 'b'], '']);
		// From its own code.
		await click(b, '.reload');
		await until(async () => (await kept<string[]>('destroyed')).length === 3, 'again');
	});

	test('asked again before it is there: one at a time', async () => {
		const a = await open('/kept/twice?wait=300');
		const before = await requests();
		const press = () => app.eval(`([1, 2, 3].forEach(() => void window.__tabs.reload()), true)`);
		await press();
		await Bun.sleep(100);
		await press();
		await until(async () => (await text(a, '.loads')) === '2', 'made again');
		await Bun.sleep(500);
		expect([await text(a, '.loads'), await requests()]).toEqual(['2', before + 1]);
	});

	test('a page in error comes back, or its error does', async () => {
		const other = await open('/kept/a');
		const greeting = await text(other, '.greeting');
		const a = await open('/kept/flaky');
		expect(await text(a, 'h1')).toBe('500');
		expect(await reload()).toBe(true);
		// The error may come from the layouts: their loads ran too, for every tab.
		expect(await text(a, '.greeting')).not.toBe(greeting);
		await activate(other);
		await until(async () => (await text(other, '.greeting')) === (await text(a, '.greeting')), 'the same layout');
		await activate(a);
		expect([await text(a, 'h1'), await text(a, '.loads'), await at()]).toEqual(['flaky', '2', '/kept/flaky']);
		const b = await open('/kept/broken');
		expect(await reload()).toBe(true);
		expect([await text(b, 'h1'), await at()]).toEqual(['500', '/kept/broken']);
	});

	test("something isn't saved: the user says, for this tab alone, once", async () => {
		const a = await open('/kept/a');
		await open('/kept/b', { background: true });
		const loads = await text(a, '.loads');
		await app.eval(`(window.__asked = 0, window.__setAnswers(() => (window.__asked++, new Promise((done) => (window.__answer = done)))), window.__a = document.querySelector('.text'), true)`);
		const asked = (n: number) => until(async () => (await app.eval('window.__asked')) === n, `question ${n}`);
		for (const [i, how] of ['cancel', 'unsaved'].entries()) {
			await app.eval(`(Object.assign(window.__kept, { cancel: '', unsaved: '', navigations: [], ${how}: 'a' }), void (window.__over = window.__tabs.reload()), true)`);
			await asked(i + 1);
			// Again while it's asked: nothing.
			expect(await reload()).toBe(false);
			expect(await app.eval(`(window.__answer(false), window.__over)`)).toBe(false);
			expect([await app.eval('window.__asked'), await text(a, '.loads'), await app.eval('window.__a.isConnected')]).toEqual([i + 1, loads, true]);
			expect(await kept('navigations')).toEqual(['a before leave']);
		}
		await app.eval(`(void (window.__over = window.__tabs.reload()), true)`);
		await asked(3);
		expect(await app.eval(`(window.__answer(true), window.__over)`)).toBe(true);
		expect([await text(a, '.loads'), await app.eval('window.__a.isConnected')]).toEqual([String(Number(loads) + 1), false]);
		// Also while it's on its way elsewhere, which it let happen.
		await app.eval(`(Object.assign(window.__kept, { cancel: '', unsaved: '' }), void window.__tabs.retained.get('${a}').router._goto('/kept/a-far?wait=600', {}, 0).catch(() => {}), true)`);
		await until(async () => (await text(a, '.going')) === 'goto', 'on its way');
		await app.eval(`(window.__kept.cancel = 'a', void (window.__over = window.__tabs.reload()), true)`);
		await asked(4);
		expect(await app.eval(`(window.__answer(false), window.__over)`)).toBe(false);
		await until(async () => (await text(a, 'h1')) === 'a-far', 'there');
		// Another tab's page isn't asked, nor the layout: nobody leaves it.
		await app.eval(`(window.__guard = (n) => (window.__guarded = n.type, n.cancel()), window.__guarded = '', true)`);
		await app.eval(`(Object.assign(window.__kept, { cancel: 'b', unsaved: 'b' }), true)`);
		expect(await reload()).toBe(true);
		expect(await app.eval('[window.__asked, window.__guarded]')).toEqual([4, '']);
	});

	test('what its page does meanwhile stays: a shallow entry, a fragment', async () => {
		const a = await open('/kept/meanwhile?wait=400');
		const during = async (what: string) => {
			await app.eval(`(void (window.__over = window.__tabs.reload()), true)`);
			await until(async () => (await text(a, '.going')) === 'enter', 'on its way');
			await inTab(a, `(${what}, true)`);
			expect(await app.eval('window.__over')).toBe(true);
			return [await text(a, '.loads'), (await state(a))![7], await app.eval('location.hash'), await app.eval(`window.__tabs.retained.get('${a}').page.url.hash`)];
		};
		expect(await during(`el.querySelector('.note').click()`)).toEqual(['2', 'noted', '', '']);
		await app.eval('(history.back(), true)');
		await until(async () => (await state(a))![7] === '-', 'Back');
		expect(await text(a, '.loads')).toBe('2');
		expect(await during(`(el.querySelector('.next').insertAdjacentHTML('afterend', '<a class="to" href="?wait=400#field">To</a>'), el.querySelector('.to').click())`)).toEqual(['3', '-', '#field', '#field']);
	});

	test('its tab hidden meanwhile: the page made again is there when it is back, as it was left', async () => {
		const [a, b] = [await open('/kept/away?wait=300'), await open('/kept/b')];
		await activate(a);
		await inTab(a, `(el.scrollTop = 200, true)`);
		await Bun.sleep(100);
		await app.eval(`(window.__kept.navigations = [], window.__over = 'pending', window.__tabs.reload().then((is) => (window.__over = is)), true)`);
		await until(async () => (await text(a, '.going')) === 'enter', 'on its way');
		await activate(b);
		await Bun.sleep(600);
		// Loaded, and nothing says it still is: it waits for its tab.
		expect([await text(a, '.loads'), await app.eval(`window.__tabs.retained.get('${a}').navigation`), await app.eval('window.__over'), await app.eval('window.__navigating()')]).toEqual(['1', null, 'pending', null]);
		await activate(a);
		await until(async () => (await app.eval('window.__over')) === true, 'over');
		expect([await text(a, '.loads'), await inTab(a, 'el.scrollTop'), await text(a, '.going'), await text(a, '.navigations')]).toEqual(['2', 200, '-', '1']);
		expect((await kept<string[]>('navigations')).filter((s) => s.startsWith('away'))).toEqual(['away before leave', 'away after enter']);
		// Closed, or its page let go: over too.
		const c = await open('/read/pause');
		await until(async () => (await text(c, '.ready')) === '1', 'read');
		await inTab(c, `(el.querySelector('.draft').value = 'a draft', el.querySelector('.draft').dispatchEvent(new Event('input', { bubbles: true })), true)`);
		await app.eval(`(void window.__tabs.reload(), true)`);
		await activate(b);
		await Bun.sleep(900);
		await activate(c);
		await until(async () => (await text(c, '.own')) === '2', 'read again');
		expect(await inTab(c, `el.querySelector('.draft').value`)).toBe('a draft'); // its snapshot
		await activate(a);
		await app.eval(`(window.__over = 'pending', window.__tabs.reload().then((is) => (window.__over = is)), true)`);
		await activate(b);
		await Bun.sleep(600);
		await app.eval(`(window.__tabs.close('${a}'), true)`);
		await until(async () => (await app.eval('window.__over')) === false, 'closed');
	});

	test('a hidden one loads again when it is shown, scrolled where it was; with something not saved, it is shown and asked', async () => {
		const a = await open('/kept/hidden');
		const again = String(Number(await text(a, '.loads')) + 1);
		await inTab(a, `(el.querySelector('.box').scrollTop = 222, el.scrollTop = 150, true)`);
		await Bun.sleep(100);
		const b = await open('/kept/b');
		const before = await requests();
		expect(await reload(a)).toBe(true);
		await Bun.sleep(100);
		expect([await requests(), await at(), await text(a, '.loads')]).toEqual([before, '/kept/b', null]);
		await activate(a);
		await until(async () => (await text(a, '.loads')) === again, 'loaded again');
		await Bun.sleep(50);
		expect(await inTab(a, `[el.querySelector('.box').scrollTop, el.scrollTop]`)).toEqual([222, 150]);
		await activate(b);
		await app.eval(`(window.__setAnswers(() => (window.__asked = window.__tabs.activeId, false)), window.__kept.unsaved = 'hidden', true)`);
		expect(await reload(a)).toBe(false);
		expect([await app.eval('window.__asked'), await text(a, '.loads')]).toEqual([a, again]);
		await until(async () => (await at()) === '/kept/hidden', 'its address');
	});

	test('it redirects now: there, from the top; it navigates meanwhile: where it goes', async () => {
		const a = await open('/kept/once');
		await inTab(a, `(el.scrollTop = 200, true)`);
		await Bun.sleep(100);
		expect(await reload()).toBe(true);
		expect([await text(a, 'h1'), await at(), await inTab(a, 'el.scrollTop')]).toEqual(['arrived', '/kept/arrived', 0]);
		expect(await app.eval(`window.__tabs.get('${a}').path`)).toBe('/kept/arrived');
		const b = await open('/kept/left?wait=400');
		await app.eval(`(void (window.__over = window.__tabs.reload()), true)`);
		await Bun.sleep(100);
		await click(b, '.next');
		await until(async () => (await text(b, 'h1')) === 'left-next', 'the link');
		expect([await app.eval('window.__over'), await text(b, '.going')]).toEqual([false, '-']);
		await Bun.sleep(600);
		expect([await text(b, 'h1'), await at()]).toEqual(['left-next', '/kept/left-next']);
		// Its page isn't left for another tab's: one that only redirects to a page with a view of its own stays there.
		const c = await open('/kept/once5?to=/live');
		await app.eval(`(window.__guard = (n) => (window.__guarded = n.type), true)`);
		for (let i = 0; i < 2; i++) {
			expect(await reload(c)).toBe(false);
			await until(async () => (await app.eval('window.__tabs.active.path')) === '/live', 'the other tab');
			expect([await text(c, '.going'), await text(c, '.loads'), await app.eval(`window.__tabs.get('${c}').path`)]).toEqual(['-', '1', '/kept/once5?to=/live']);
			await activate(c);
			expect(await app.eval('window.__navigating()')).toBe(null);
		}
		await click(c, '.next');
		await until(async () => (await text(c, 'h1')) === 'once5-next', 'the link');
		expect(await app.eval('window.__guarded')).toBe('link');
		// A link that ends there leaves its tab as it was, too.
		await app.eval(`(void window.__tabs.retained.get('${c}').router._goto('/kept/once5?to=/live', {}, 0), true)`);
		await until(async () => (await app.eval('window.__tabs.active.path')) === '/live', 'the other tab');
		expect([await text(c, '.going'), await text(c, 'h1'), await app.eval(`window.__tabs.get('${c}').path`)]).toEqual(['-', 'once5-next', '/kept/once5-next']);
		await activate(b);
		// The other way round: a link asked, then a reload. It's the page on screen again.
		await app.eval(`(void window.__tabs.retained.get('${b}').router._goto('/kept/far?wait=400', {}, 0).catch(() => {}), true)`);
		await until(async () => (await text(b, '.going')) === 'goto', 'on its way');
		expect(await reload()).toBe(true);
		await Bun.sleep(600);
		expect([await text(b, 'h1'), await text(b, '.loads'), await at()]).toEqual(['left-next', '2', '/kept/left-next']);
	});

	test('what it reads with remote queries is read again, and nobody shows a placeholder meanwhile', async () => {
		const a = await open('/read/x');
		const b = await open('/read/y', { split: 'right' });
		await until(async () => (await text(a, '.ready')) === '1' && (await text(b, '.ready')) === '1' && (await text(a, '.shared')) !== '…', 'read');
		const shared = Number(await text(a, '.shared')) + 1;
		await activate(a);
		await app.eval(`(window.__read.length = 0, true)`);
		await inTab(a, `(el.querySelector('.draft').value = 'a draft', el.querySelector('.draft').dispatchEvent(new Event('input', { bubbles: true })), true)`);
		await watch(`['.own', '.shared', '.ready'].map((s) => say('${a}', s) + say('${b}', s))`);
		expect(await reload()).toBe(true);
		await Bun.sleep(200);
		const frames = await stop();
		expect(frames.at(-1)).toEqual(['21', `${shared}${shared}`, '21']);
		expect(await inTab(a, `el.querySelector('.draft').value`)).toBe('a draft'); // its snapshot
		expect(await app.eval(`window.__read.filter((s) => s.endsWith('loading'))`)).toEqual([]);
		expect(frames.flat().filter((s) => /\D/.test(String(s)))).toEqual([]);
		// One that takes too long: the page is made again without waiting for it, and it comes there.
		const c = await open('/read/slow');
		await until(async () => (await text(c, '.ready')) === '1', 'read');
		const from = Date.now();
		expect(await reload()).toBe(true);
		expect(Date.now() - from).toBeLessThan(4500);
		expect(await text(c, '.own')).toBe('1');
		// Asked again before that: the last one asked is the one that stays.
		expect(await reload()).toBe(true);
		expect(await text(c, '.own')).toBe('3');
		await Bun.sleep(2500);
		expect(await text(c, '.own')).toBe('3');
	}, 30_000);

	const remote = () => app.eval<number>(`performance.getEntriesByType('resource').filter((e) => e.name.includes('/remote/')).length`);

	test('only what its page reads is read again; a query sends its own tab elsewhere; a live one goes on', async () => {
		const a = await open('/read/p1');
		for (const id of ['p2', 'p3']) {
			await app.eval(`(void window.__tabs.retained.get('${a}').router._goto('/read/${id}', {}, 0), true)`);
			await until(async () => (await text(a, '.ready')) === '1' && (await text(a, 'h1')) === `Read ${id}`, id);
		}
		const before = await remote();
		expect(await reload()).toBe(true);
		expect([await text(a, '.own'), (await remote()) - before]).toEqual(['2', 2]); // its own, and the shared one

		const [b, c] = [await open('/read/leaves'), await open('/kept/b', { split: 'right' })];
		await until(async () => (await text(b, '.ready')) === '1', 'read');
		expect(await reload(b)).toBe(false);
		await until(async () => (await text(b, 'h1')) === 'arrived', 'elsewhere');
		expect([await text(c, 'h1'), await at(), await app.eval(`window.__tabs.get('${b}').path`)]).toEqual(['b', '/kept/b', '/kept/arrived']);

		// Two that read it, reloaded together: the one whose answer sends elsewhere goes there. Gone since, it stays where it is.
		const [e, f] = [await open('/read/departs'), await open('/read/departs', { split: 'right' })];
		await until(async () => (await text(e, '.ready')) === '1' && (await text(f, '.ready')) === '1', 'read');
		await app.eval(`(window.__over = Promise.all([window.__tabs.reload('${e}'), new Promise((r) => setTimeout(r, 100)).then(() => window.__tabs.reload('${f}'))]), true)`);
		expect(await app.eval('window.__over')).toEqual([false, true]);
		await until(async () => (await text(e, 'h1')) === 'arrived', 'elsewhere');
		expect([await text(f, 'h1'), await text(f, '.own')]).toEqual(['Read departs', '3']);
		const g = await open('/read/departs-late');
		await until(async () => (await text(g, '.ready')) === '1', 'read');
		await app.eval(`(void window.__tabs.reload(), true)`);
		await Bun.sleep(100);
		await app.eval(`(void window.__tabs.retained.get('${g}').router._goto('/kept/chosen', {}, 0), true)`);
		await Bun.sleep(1000);
		expect([await text(g, 'h1'), await at()]).toEqual(['chosen', '/kept/chosen']);
		// What it only preloaded isn't its own (the query its `load` reads once it has waited is nobody's, and may be read again).
		const reads = (id: string) =>
			app.eval<number>(
				`performance.getEntriesByType('resource').filter((e) => e.name.includes('/remote/') && atob((new URL(e.name).searchParams.get('payload') ?? '').replaceAll('-', '+').replaceAll('_', '/')) === '["${id}"]').length`,
			);
		await app.eval(`window.__tabs.retained.get('${g}').router.preloadData('/loaded/ahead').then(() => true)`);
		expect([await reads('ahead'), await reload(), await reads('ahead')]).toEqual([1, true, 1]);

		const d = await open('/read/live');
		const ticks = async () => Number(await text(d, '.live'));
		const goesOn = async () => {
			const from = await ticks();
			await until(async () => (await ticks()) !== from && (await ticks()) > 1, 'another');
		};
		await goesOn();
		await app.eval(`(window.__kept.unsaved = 'live', window.__setAnswers(() => false), true)`);
		expect(await reload()).toBe(false);
		await goesOn();
		await app.eval(`(window.__setAnswers(() => true), true)`);
		expect(await reload()).toBe(true);
		await goesOn();
	}, 30_000);

	test("what its loads read is read again, whoever else reads it; one that fails is the page's error, until it no longer does", async () => {
		const other = await open('/read/both');
		const a = await open('/loaded/both', { split: 'right' });
		await until(async () => (await text(other, '.ready')) === '1', 'read');
		const cached = Number(await text(a, '.cached'));
		expect([await text(a, '.count'), await text(a, '.later')]).toEqual(['1', '1']);
		await app.eval(`(window.__read.length = 0, true)`);
		expect(await reload(a)).toBe(true);
		expect([await text(a, '.count'), await text(a, '.later'), Number(await text(a, '.cached'))]).toEqual(['2', '2', cached + 1]);
		expect([await text(other, '.own'), await app.eval(`window.__read.filter((s) => s.endsWith('loading'))`)]).toEqual(['2', []]);
		const b = await open('/loaded/fails');
		expect([await text(b, '.count'), Number(await text(b, '.cached'))]).toEqual(['1', cached + 1]); // from the browser's cache
		expect(await reload()).toBe(true);
		expect([await text(b, 'h1'), await text(b, '.count')]).toEqual(['500', null]);
		expect(await reload()).toBe(true);
		expect([await text(b, 'h1'), await text(b, '.count')]).toEqual(['Loaded fails', '3']);
	});

	test('a tab with a view of its own reloads it', async () => {
		const live = await app.eval<string>(`window.__tabs.open('/live').id`);
		await until(async () => (await at()) === '/live' && (await shown()).length === 0, 'its view', 15_000);
		const layouts = await app.eval('window.__layouts');
		const born = () => app.platform<number>('view', 'executeJavaScript', { id: `app-${live}`, code: 'performance.timeOrigin' });
		const first = await born();
		expect(await reload()).toBe(true);
		await until(async () => (await born()) > first, 'made again');
		expect([await app.eval('window.__layouts'), await at()]).toEqual([layouts, '/live']);
		await app.eval(`(window.__tabs.close('${live}'), true)`);
	}, 30_000);
});

describe('panes', () => {
	const two = async () => {
		const a = await open('/kept/a');
		const b = await open('/kept/b', { split: 'right' });
		await until(async () => (await shown()).length === 2, 'both');
		return [a, b] as const;
	};
	const box = (id: string) => inTab<{ x: number; y: number; width: number; height: number }>(id, `(({ x, y, width, height }) => ({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }))(el.getBoundingClientRect())`);
	/** A tab dragged with the pointer, from its bar to a point of the window. */
	const drag = (tab: string, x: number, y: number) =>
		app.eval(`(() => {
			const el = document.getElementById('app-tab-${tab}');
			const r = el.getBoundingClientRect();
			const at = (type, x, y, buttons = 1) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 9, button: 0, buttons, clientX: x, clientY: y, screenX: x, screenY: y }));
			at('pointerdown', r.left + 10, r.top + 10);
			at('pointermove', r.left + 30, r.top + 30);
			at('pointermove', ${x}, ${y});
			window.__drop = JSON.stringify(window.__tabs.panes.drop);
			at('pointerup', ${x}, ${y}, 0);
			return true;
		})()`);

	test('split, resized, the focus changed, closed: the layout and the pages are never made again, nothing loads', async () => {
		const a = await open('/kept/a');
		const b = await open('/kept/b');
		await inTab(a, `(window.__a = el.querySelector('.text'), window.__a.value = 'typed', true)`);
		await inTab(b, `(window.__b = el.querySelector('.text'), window.__b.value = 'too', el.querySelector('.box').scrollTop = 222, true)`);
		await Bun.sleep(50);
		const [layouts, before] = [await app.eval('window.__layouts'), await requests()];
		const first = await box(b);
		await drag(b, first.x + first.width - 40, first.y + first.height / 2);
		await until(async () => (await panes()).length === 2 && (await shown()).length === 2, 'two panes');
		await until(async () => (await box(a)).x + (await box(a)).width < (await box(b)).x, 'side by side');
		const wide = (await box(a)).width;
		await app.eval(`(() => { const p = window.__tabs.panes; p.resizeTo(p.root.id, 0, 0.3); return true; })()`);
		await until(async () => (await box(a)).width < wide - 50, 'resized');
		// @container: the page answers to its pane.
		expect(await inTab(a, `getComputedStyle(el.querySelector('h1')).fontSize`)).toBe('11px');
		await app.eval(`(window.__tabs.focusPane(1), window.__tabs.focusPane(1), true)`);
		// B's tab to the other pane's bar.
		const bar = await app.eval<{ x: number; y: number }>(`(() => { const r = document.getElementById('app-tab-${a}').getBoundingClientRect(); return { x: r.right + 5, y: r.top + 5 }; })()`);
		await drag(b, bar.x, bar.y);
		await until(async () => (await panes()).length === 1 && (await shown()).join() === b, 'one pane');
		expect(await app.eval(`[window.__a.isConnected, window.__a.value, window.__b.isConnected, window.__b.value, document.getElementById('app-panel-${b}').querySelector('.box').scrollTop]`)).toEqual([true, 'typed', true, 'too', 222]);
		expect([await app.eval('window.__layouts'), await requests()]).toEqual([layouts, before]);
		expect(await kept('mounted')).toEqual(['a', 'b']);
		expect(await kept('destroyed')).toEqual([]);
	});

	/** The line between the first two panes: `at(type, dx)` is the pointer on it, `frame()` a frame drawn. What a
	 *  page takes to lay out is `spent`, not this machine's: nothing, unless the test says so. */
	const line = <T>(code: string) =>
		app.eval<T>(`(async () => {
			const el = document.querySelector('[data-sd-splitter]'), from = el.getBoundingClientRect();
			const at = (type, dx, buttons = 1) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 9, button: 0, buttons, clientX: from.left + dx, clientY: from.top + 40 }));
			const moved = () => Math.round(el.getBoundingClientRect().left - from.left);
			const frame = () => new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
			const effects = async () => { for (let i = 0; i < 20; i++) await null; };
			/** How far each page is from its pane's body: 0, without a gap or an overlap. */
			const off = () => Math.max(...window.__tabs.panes.panes.flatMap((p) => {
				const [a, b] = ['app-panel-' + p.shown, 'app-pane-body-' + p.id].map((id) => document.getElementById(id).getBoundingClientRect());
				return ['left', 'top', 'width', 'height'].map((k) => Math.abs(a[k] - b[k]));
			}));
			let spent = 0;
			performance.now = () => spent;
			try {
				// A page is drawn alone at first, to know what it takes.
				at('pointerdown', 0);
				for (let i = 1; i <= 8; i++) at('pointermove', i % 2), await frame();
				at('pointermove', 0), at('pointerup', 0, 0);
				await frame();
				${code}
			} finally {
				delete performance.now;
			}
		})()`);

	test('the line dragged: one size a frame, under the pointer, and the last one when it is let go', async () => {
		const [a] = await two();
		await inTab(a, `(el.scrollTop = 300, el.querySelector('.box').scrollTop = 111, el.querySelector('.text').value = 'typed', el.querySelector('.text').focus({ preventScroll: true }), true)`);
		const r = await line<Record<string, unknown>>(`
			let sizes = 0;
			new MutationObserver((changes) => (sizes += changes.length)).observe(document.querySelector('[data-sd-pane-slot]'), { attributes: true, attributeFilter: ['style'] });
			at('pointerdown', 0);
			await frame();
			// Several moves before the next frame, Svelte's effects run after each.
			for (const dx of [-10, -20, -30, -40, -50]) at('pointermove', dx), await effects();
			const before = sizes;
			await frame();
			const drawn = { before, sizes, moved: moved(), off: off() };
			// Let go before the frame: at its last move, and nothing of it left for the next press.
			at('pointermove', -90), at('pointerup', -90, 0);
			await effects();
			const released = { moved: moved(), off: off() };
			at('pointerdown', -90);
			await frame();
			const again = moved();
			// Canceled before the frame: where it was.
			at('pointermove', -140), dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
			await frame();
			const canceled = moved();
			// Let go further than the last move, which was drawn: there.
			at('pointerdown', -90), at('pointermove', -60);
			await frame();
			at('pointerup', -30, 0);
			await effects();
			const further = { moved: moved(), off: off() };
			// Pressed and let go in place: nothing of the drag before.
			at('pointerdown', -30), at('pointerup', -30, 0);
			await frame();
			return { drawn, released, again, canceled, further, pressed: moved() };
		`);
		expect(r).toEqual({ drawn: { before: 0, sizes: 1, moved: -50, off: 0 }, released: { moved: -90, off: 0 }, again: -90, canceled: -90, further: { moved: -30, off: 0 }, pressed: -30 });
		expect(await inTab(a, `[el.scrollTop, el.querySelector('.box').scrollTop, el.querySelector('.text').value, document.activeElement === el.querySelector('.text')]`)).toEqual([300, 111, 'typed', true]);
	});

	test('the line dragged: a page follows its pane, its container only when something in it would see it', async () => {
		const [a, b] = await two();
		await open('/kept/c', { split: 'bottom' });
		await until(async () => (await shown()).length === 3, 'three pages');
		for (const dir of ['ltr', 'rtl']) {
			await app.eval(`(document.documentElement.dir = '${dir}', window.__tabs.panes.resetBoundary(window.__tabs.panes.root.id, 0), true)`);
			await until(() => app.eval<boolean>(`window.__tabs.panes.rtl === ${dir === 'rtl'}`), dir);
			// A's page, from 80 px over what its @container asks to 80 px under, and back.
			const r = await line<{ steps: { width: number; container: number; small: boolean; off: number; late: number; wide: number }[]; end: number[] }>(`
				const page = document.getElementById('app-panel-${a}'), other = document.getElementById('app-panel-${b}');
				const wide = other.appendChild(Object.assign(document.createElement('div'), { style: 'width: 100cqw; height: 1px' }));
				let container = page;
				while (!getComputedStyle(container).containerName.includes('kitop-pane')) container = container.parentElement;
				const width = () => page.getBoundingClientRect().width, start = width(), sign = ${dir === 'rtl' ? -1 : 1}, steps = [];
				at('pointerdown', 0);
				for (let i = 0; i <= 32; i++) {
					const dx = Math.round(450 + 80 * Math.cos((i / 16) * Math.PI) - start) * sign;
					at('pointermove', dx);
					await frame();
					steps.push({ width: width(), container: container.getBoundingClientRect().width, small: getComputedStyle(page.querySelector('h1')).fontSize === '11px', off: off(), late: moved() - dx, wide: wide.getBoundingClientRect().width - other.getBoundingClientRect().width });
				}
				at('pointermove', -20), at('pointerup', -20, 0);
				await effects();
				wide.remove();
				return { steps, end: [container.getBoundingClientRect().width - width(), off()] };
			`);
			expect(r.steps.filter((s) => s.small !== s.width <= 450 || s.off || Math.abs(s.late) > 1 || s.wide)).toEqual([]);
			expect(new Set(r.steps.map((s) => s.small)).size).toBe(2);
			// Where it was, then once each way over the 450 px: not at each of the 33 steps.
			expect(new Set(r.steps.map((s) => s.container)).size).toBeLessThanOrEqual(4);
			expect(r.end).toEqual([0, 0]);
		}
		await app.eval(`(document.documentElement.dir = '', true)`);
	});

	test('the line dragged: a page that takes longer than a frame waits for the pointer to rest, the line never does', async () => {
		const [a, b] = await two();
		await inTab(a, `(el.scrollTop = 300, el.querySelector('.box').scrollTop = 111, el.querySelector('.text').value = 'typed', true)`);
		for (const direction of ['row', 'column']) {
			if (direction === 'column') {
				await app.eval(`(window.__tabs.panes.moveBeside('${b}', window.__tabs.panes.panes[0].id, 'bottom'), true)`);
				await until(() => app.eval<boolean>(`!!document.querySelector('[data-sd-splitter="column"]')`), 'one over the other');
			}
			const size = direction === 'row' ? 'width' : 'height';
			// One takes long to lay out, the other to draw again in the next frame, as a chart does.
			const spend = direction === 'row' ? '(spent += 30)' : 'requestAnimationFrame(() => (spent += 30))';
			const r = await line<Record<string, any>>(`
				const [slow, quick] = ['${a}', '${b}'].map((id) => document.getElementById('app-panel-' + id));
				const body = (page) => document.getElementById('app-pane-body-' + window.__tabs.panes.panes.find((p) => 'app-panel-' + p.shown === page.id).id);
				const length = (el) => el.getBoundingClientRect().${size};
				/** How much longer it is than its pane, and whether its pane clips it. */
				const over = (page) => Math.round(length(page) - length(body(page)));
				const clipped = () => Math.abs(length(slow.parentElement) - length(body(slow))) < 1;
				const container = () => slow.closest('[data-sd-pane-container]').getBoundingClientRect().width;
				const line = () => { const r = el.getBoundingClientRect(); return Math.round(${direction === 'row' ? 'r.left - from.left' : 'r.top - from.top'}); };
				const move = (type, by, buttons) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 9, button: 0, buttons: buttons ?? 1, clientX: from.left + 40 * ${direction === 'column' ? 1 : 0} + ${direction === 'row' ? 'by' : 0}, clientY: from.top + ${direction === 'column' ? 'by' : 40} }));
				let laidOut = 0;
				const observer = new ResizeObserver(() => (laidOut++, ${spend}));
				observer.observe(slow);
				await frame();
				move('pointerdown', 0);
				for (let by = 1; by <= 14; by++) move('pointermove', -by), await frame();
				const under = document.elementFromPoint(from.left + 200, from.top + 200);
				const cursor = [getComputedStyle(under).cursor, slow.contains(under)];
				laidOut = 0;
				const steps = [], was = container();
				for (const by of [-20, -40, -60, -80]) move('pointermove', by), await frame(), steps.push([line() - by, over(quick), clipped(), container() - was]);
				// What is past its pane isn't over the other one.
				const edge = body(slow).getBoundingClientRect();
				const there = ${direction === 'row' ? 'document.elementsFromPoint(edge.right + 25, edge.top + 100)' : 'document.elementsFromPoint(edge.left + 100, edge.bottom + 60)'};
				const during = { steps, laidOut, over: over(slow) > 60, spills: there.some((e) => slow.contains(e)) };
				// The pointer rests: it takes its size, without a move.
				const still = Date.now();
				while (over(slow) && Date.now() - still < 5000) await new Promise((done) => setTimeout(done, 5));
				const waited = Date.now() - still;
				const rested = { over: over(slow), laidOut, waited: waited > 50 && waited < 1500 };
				// Wider than its page now.
				for (const by of [-60, -40]) move('pointermove', by), await frame();
				const back = { over: over(slow) < -30, quick: over(quick), laidOut };
				move('pointerup', -30, 0);
				await effects();
				const released = { line: line(), off: off(), style: slow.style.cssText, shield: under.isConnected };
				move('pointerdown', -30);
				for (const by of [-50, -90]) move('pointermove', by), await frame();
				const again = over(slow) > 30;
				dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
				await frame();
				const canceled = { line: line(), off: off(), style: slow.style.cssText };
				observer.disconnect();
				return { cursor, during, rested, back, released, again, canceled };
			`);
			const step = [0, 0, true, 0];
			expect({ direction, ...r }).toEqual({
				direction,
				cursor: [direction === 'row' ? 'col-resize' : 'row-resize', false],
				during: { steps: [step, step, step, step], laidOut: 0, over: true, spills: false },
				rested: { over: 0, laidOut: 1, waited: true },
				back: { over: true, quick: 0, laidOut: 1 },
				released: { line: -30, off: 0, style: '', shield: false },
				again: true,
				canceled: { line: -30, off: 0, style: '' },
			});
		}
		expect(await inTab(a, `[el.scrollTop, el.querySelector('.box').scrollTop, el.querySelector('.text').value]`)).toEqual([300, 111, 'typed']);
	});

	test('the line dragged while a tab gives way to another in its pane: neither keeps a size of its own', async () => {
		const [a, b] = await two();
		await app.eval(`(window.__tabs.focus(window.__tabs.panes.panes[0].id), true)`);
		const c = await open('/kept/c');
		expect(await shown()).toEqual(expect.arrayContaining([b, c]));
		const r = await line<Record<string, unknown>>(`
			const [first, second] = ['${c}', '${a}'].map((id) => document.getElementById('app-panel-' + id));
			const observer = new ResizeObserver(() => (spent += 30));
			for (const page of [first, second]) observer.observe(page);
			at('pointerdown', 0);
			for (let dx = -5; dx >= -80; dx -= 5) at('pointermove', dx), await frame();
			const waits = first.getBoundingClientRect().width - first.parentElement.getBoundingClientRect().width > 20;
			window.__tabs.activate('${a}');
			for (let i = 0; i < 300 && second.hidden; i++) await new Promise((done) => setTimeout(done, 10));
			for (const dx of [-90, -100, -110]) at('pointermove', dx), await frame();
			at('pointerup', -120, 0);
			await effects();
			observer.disconnect();
			return { waits, hidden: [first.hidden, second.hidden], styles: [...document.querySelectorAll('[data-sd-pane-page]')].map((page) => page.style.cssText).join(''), off: off() };
		`);
		expect(r).toEqual({ waits: true, hidden: [true, false], styles: '', off: 0 });
	});

	test('the line dragged: what comes to see its width meanwhile, in a page, sees the one it has', async () => {
		const [a, b] = await two();
		// `add` puts it in the page; `fits` says whether it sees the page's width, `wide`, or an earlier one.
		const wide = `(el) => Math.abs(el.getBoundingClientRect().width - wide()) < 1`;
		const ways: Record<string, string> = {
			element: `const el = page.appendChild(Object.assign(document.createElement('div'), { style: 'width: 100cqw; height: 1px' })); return { fits: () => (${wide})(el), undo: () => el.remove() };`,
			style: `const el = page.querySelector('.count'); el.style.width = '100cqw'; return { fits: () => (${wide})(el), undo: () => el.removeAttribute('style') };`,
			// The stylesheet is there from the start, for nothing yet.
			class: `const el = page.querySelector('.count'); el.classList.add('all-of-it'); return { fits: () => (${wide})(el), undo: () => el.classList.remove('all-of-it') };`,
			// Between the width at the press and the one now.
			rule: `const n = sheet.sheet.insertRule('@container kitop-pane (max-width: ' + (wide() + 10) + 'px) { .count { outline: 3px solid red } }', sheet.sheet.cssRules.length); return { fits: () => getComputedStyle(page.querySelector('.count')).outlineWidth === '3px', undo: () => sheet.sheet.deleteRule(n) };`,
			shadow: `const host = document.createElement('div'); const root = host.attachShadow({ mode: 'open' }); root.innerHTML = '<style>p { width: 100cqw; margin: 0 }</style><p></p>'; page.append(host); return { fits: () => (${wide})(root.querySelector('p')), undo: () => host.remove() };`,
		};
		for (const [way, add] of Object.entries(ways)) {
			const r = await line<{ held: boolean; fits: boolean[]; other: number }>(`
				const page = document.getElementById('app-panel-${a}'), other = document.getElementById('app-panel-${b}');
				const sheet = document.head.appendChild(document.createElement('style'));
				sheet.textContent = '.all-of-it { width: 100cqw }';
				const wide = () => page.getBoundingClientRect().width;
				const containerOf = (el) => { while (!getComputedStyle(el).containerName.includes('kitop-pane')) el = el.parentElement; return el; };
				const mine = containerOf(page), its = containerOf(other), start = mine.getBoundingClientRect().width, others = new Set();
				at('pointerdown', 0), at('pointermove', -40);
				await frame();
				const held = mine.getBoundingClientRect().width === start && wide() < start;
				const { fits, undo } = (() => { ${add} })();
				await frame();
				const seen = [fits()];
				for (const dx of [-50, -60]) at('pointermove', dx), await frame(), seen.push(fits()), others.add(its.getBoundingClientRect().width);
				at('pointermove', 0), at('pointerup', 0, 0);
				await effects();
				undo(), sheet.remove();
				return { held, fits: seen, other: others.size };
			`);
			// Before, nothing in the page saw it: its container waited, and the other page's goes on waiting.
			expect({ way, ...r }).toEqual({ way, held: true, fits: [true, true, true], other: 1 });
		}
	});

	test('the line dragged: what is laid out by the width of a container in the page is, at each width, and the page is as it was after', async () => {
		const [a] = await two();
		const r = await line<{ steps: { width: number; outer: string; inner: string; wrong: string[] }[]; pressed: number; end: unknown }>(`
			const page = document.getElementById('app-panel-${a}');
			const sheet = document.head.appendChild(document.createElement('style'));
			sheet.textContent = \`
				.outer { container: outer / inline-size; width: 80% }
				.inner { container-type: inline-size; width: 50%; padding: 0 10px }
				.units { container-type: inline-size; width: 50%; font-size: 16px }
				@container (max-width: 160px) { .leaf { letter-spacing: 1px } }
				@container outer (width > 320px) { .leaf { word-spacing: 2px } }
				@container (min-width: 10em) { .unit { width: 50cqw } }
			\`;
			const outer = page.appendChild(Object.assign(document.createElement('section'), { className: 'outer' }));
			outer.innerHTML = '<div class="inner" style="color: red;"><p class="leaf">Text</p></div><div class="units"><p class="unit">Text</p></div>';
			const inner = outer.querySelector('.inner'), leaf = outer.querySelector('.leaf'), units = outer.querySelector('.units'), unit = outer.querySelector('.unit');
			const wrong = () => {
				const css = getComputedStyle(leaf), [all, its, room] = [outer, units, inner].map((el) => el.getBoundingClientRect().width);
				return [
					(css.letterSpacing === '1px') !== room - 20 <= 160 && 'inner ' + room,
					(css.wordSpacing === '2px') !== all > 320 && 'outer ' + all,
					Math.abs(unit.getBoundingClientRect().width - (its >= 160 ? its / 2 : its)) > 1 && 'units ' + its,
				].filter(Boolean);
			};
			const start = page.getBoundingClientRect().width, steps = [];
			at('pointerdown', 0);
			for (let i = 0; i <= 32; i++) {
				at('pointermove', Math.round(430 + 80 * Math.cos((i / 16) * Math.PI) - start));
				await frame();
				steps.push({ width: page.getBoundingClientRect().width, outer: getComputedStyle(outer).containerType, inner: getComputedStyle(inner).containerType, wrong: wrong() });
			}
			at('pointerup', -20, 0);
			await effects();
			const end = { outer: getComputedStyle(outer).containerType, inner: getComputedStyle(inner).containerType, units: getComputedStyle(units).containerType, styles: [outer, inner, units].map((el) => el.getAttribute('style') ?? ''), wrong: wrong(), off: off() };
			outer.remove(), sheet.remove();
			return { steps, end };
		`);
		expect(r.steps.filter((s) => s.wrong.length)).toEqual([]);
		// Both answers were asked of it.
		const widths = r.steps.map((s) => s.width);
		expect([Math.min(...widths) < 380, Math.max(...widths) > 480]).toEqual([true, true]);
		// Not containers meanwhile: WebKit would compute the style of all they hold at each of these widths.
		if (process.platform === 'darwin') expect(new Set(r.steps.slice(1).flatMap((s) => [s.outer, s.inner]))).toEqual(new Set(['normal']));
		expect(r.end).toEqual({ outer: 'inline-size', inner: 'inline-size', units: 'inline-size', styles: ['', 'color: red;', ''], wrong: [], off: 0 });
	});

	test('the line dragged: what a page does to its containers meanwhile is seen, and nothing of it is left after', async () => {
		const [a] = await two();
		const now = 'Math.abs(leaf.getBoundingClientRect().width - outer.clientWidth / 2) < 1';
		const ways: Record<string, string> = {
			// What's in a container needs its width all at once.
			class: `leaf.classList.add('half'); return { fits: () => ${now}, style: '' };`,
			element: `const el = leaf; el.remove(); leaf = outer.appendChild(Object.assign(document.createElement('p'), { className: 'leaf half' })); return { fits: () => ${now}, style: '' };`,
			sheet: `const late = document.head.appendChild(document.createElement('style')); late.textContent = '@container outer (width < 5000px) { .leaf { text-indent: 3px } }'; return { fits: () => getComputedStyle(leaf).textIndent === '3px', style: '', undo: () => late.remove() };`,
			// The page's own style goes on being its own.
			type: `outer.style.containerType = 'size'; return { fits: () => getComputedStyle(outer).containerType === 'size', style: 'container-type: size;' };`,
			contain: `outer.style.setProperty('contain', 'paint', 'important'); return { fits: () => true, style: 'contain: paint !important;' };`,
			align: `outer.style.display = 'grid'; outer.style.alignContent = 'center'; return { fits: () => getComputedStyle(outer).alignContent === 'center', style: 'align-content: center; display: grid;' };`,
			id: `leaf.id = 'active'; return { fits: () => getComputedStyle(leaf).textIndent === '5px', style: '' };`,
			attribute: `leaf.dataset.open = ''; return { fits: () => getComputedStyle(leaf).textIndent === '6px', style: '' };`,
			// One in it needs its real width now: what's in that one doesn't get the answers of the one around.
			inner: `deep.lastChild.className = 'half'; return { fits: () => getComputedStyle(deep.firstChild).fontWeight !== '900' && getComputedStyle(big).fontWeight === '900' && Math.abs(deep.lastChild.getBoundingClientRect().width - 50) < 1, style: '' };`,
			removed: `outer.remove(); return { fits: () => !/sd-cq|contain/.test(outer.getAttribute('style') ?? ''), style: '' };`,
			// A rule that code keeps is still the page's.
			rule: `rule.style.textIndent = '7px'; return { fits: () => getComputedStyle(leaf).textIndent === '7px', style: '' };`,
		};
		for (const [way, change] of Object.entries(ways)) {
			const r = await line<{ fits: boolean[]; style: string; expected: string }>(`
				const page = document.getElementById('app-panel-${a}');
				const sheet = document.head.appendChild(document.createElement('style'));
				sheet.textContent = '.outer { container: outer / inline-size; width: 80%; height: 100px } .half { width: 50cqw } .deep { container-type: inline-size; width: 100px } @container outer (width > 2px) { .leaf { color: red } #active { text-indent: 5px } [data-open] { text-indent: 6px } } @container (width > 150px) { .big { font-weight: 900 } }';
				const code = new CSSStyleSheet();
				code.insertRule('@container outer (width > 1px) { .leaf { letter-spacing: 1px } }');
				const rule = code.cssRules[0].cssRules[0];
				${way === 'rule' ? 'document.adoptedStyleSheets = [...document.adoptedStyleSheets, code];' : ''}
				const outer = page.appendChild(Object.assign(document.createElement('section'), { className: 'outer' }));
				let leaf = outer.appendChild(Object.assign(document.createElement('p'), { className: 'leaf' }));
				outer.insertAdjacentHTML('beforeend', '<p class="big">Text</p><div class="deep"><p class="big">Text</p><p>Text</p></div>');
				const big = outer.querySelector('.big'), deep = outer.querySelector('.deep');
				await frame();
				at('pointerdown', 0);
				for (const dx of [-10, -20]) at('pointermove', dx), await frame();
				const { fits, style, undo } = (() => { ${change} })();
				await frame();
				const seen = [];
				for (const dx of [-30, -50]) at('pointermove', dx), await frame(), seen.push(fits());
				at('pointermove', 0), at('pointerup', 0, 0);
				await effects();
				seen.push(fits());
				const left = outer.getAttribute('style') ?? '';
				undo?.(), outer.remove(), sheet.remove();
				document.adoptedStyleSheets = document.adoptedStyleSheets.filter((one) => one !== code);
				return { fits: seen, style: left, expected: style };
			`);
			expect({ way, fits: r.fits, style: r.style }).toEqual({ way, fits: [true, true, true], style: r.expected });
		}
	});

	test('the line dragged: what a page that waits shows at its edge, as `resize` says', async () => {
		const [a, b] = await two();
		const looks: Record<string, unknown> = {};
		for (const look of [undefined, 'fade', 'blur', 'clip', 'live']) {
			await app.eval(`(window.__setResize(${look ? `'${look}'` : ''}), true)`);
			looks[`${look}`] = await line(`
				const pages = ['${a}', '${b}'].map((id) => document.getElementById('app-panel-' + id));
				const observer = new ResizeObserver(() => (spent += 30));
				for (const page of pages) observer.observe(page);
				await frame();
				at('pointerdown', 0);
				// Each alone at first, to know.
				for (let dx = -1; dx >= -24; dx--) at('pointermove', dx), await frame();
				const seen = (page) => {
					const pane = page.parentElement.getBoundingClientRect(), its = page.getBoundingClientRect();
					const edge = page.parentElement.querySelector('[data-sd-pane-edge]');
					return {
						longer: Math.round(its.width - pane.width),
						// The side that doesn't move in the window stays where it is.
						kept: Math.abs(page === pages[0] ? its.left - pane.left : its.right - pane.right) < 1,
						edge: edge && edge.hasAttribute('data-on') ? [edge.dataset.sdPaneEdge, edge.dataset.look, Math.abs(parseFloat(edge.style.getPropertyValue('--sd-gap')) - Math.max(0, pane.width - its.width)) < 1, getComputedStyle(edge).visibility] : null,
					};
				};
				for (const dx of [-40, -80]) at('pointermove', dx), await frame();
				const during = pages.map(seen);
				// Back at the size it has: in its pane, not where its side was.
				const back = [];
				for (let dx = -26; dx <= 0; dx++) {
					at('pointermove', dx), await frame();
					for (const page of pages) if (Math.abs(seen(page).longer) < 1) back.push(page.style.translate || 'none', seen(page).edge ? 'edge' : 'no edge');
				}
				at('pointermove', -80), await frame();
				at('pointerup', -80, 0);
				await effects();
				observer.disconnect();
				const edges = pages.flatMap((page) => [...page.parentElement.querySelectorAll('[data-sd-pane-edge][data-on]')]).length;
				return { during, back: [...new Set(back)], after: { off: off(), edges, styles: pages.map((page) => page.style.cssText).join('') } };
			`);
			// Back where it was, for the next one.
			await app.eval(`(window.__tabs.panes.resetBoundary(window.__tabs.panes.root.id, 0), true)`);
			await Bun.sleep(50);
		}
		await app.eval(`(window.__setResize(), true)`);
		const after = { off: 0, edges: 0, styles: '' };
		const back = ['none', 'no edge'];
		const soft = (look: string) => ({
			during: [
				{ longer: expect.any(Number), kept: true, edge: ['right', look, true, 'visible'] },
				{ longer: expect.any(Number), kept: true, edge: ['left', look, true, 'visible'] },
			],
			back,
			after,
		});
		expect(looks).toEqual({
			undefined: soft('fade'),
			fade: soft('fade'),
			blur: soft('blur'),
			clip: { during: [{ longer: expect.any(Number), kept: true, edge: null }, { longer: expect.any(Number), kept: false, edge: null }], back, after },
			live: { during: [{ longer: 0, kept: true, edge: null }, { longer: 0, kept: true, edge: null }], back, after },
		});
		// The one on the left is cut, the one on the right is short of its pane.
		const [left, right] = (looks.fade as { during: { longer: number }[] }).during;
		expect([left!.longer > 40, right!.longer < -40]).toEqual([true, true]);
	});

	test('the room of the panes changing at each frame, as a sidebar dragged or folded: a page follows, a slow one waits, one change is at once', async () => {
		const [a, b] = await two();
		const r = await line<Record<string, unknown>>(`
			const [slow, quick] = ['${a}', '${b}'].map((id) => document.getElementById('app-panel-' + id));
			const sidebar = document.querySelector('.sidebar');
			const body = (page) => document.getElementById('app-pane-body-' + window.__tabs.panes.panes.find((p) => 'app-panel-' + p.shown === page.id).id);
			const over = (page) => Math.round(page.getBoundingClientRect().width - body(page).getBoundingClientRect().width);
			const styles = () => [slow, quick].map((page) => page.style.cssText).join('');
			const wide = async (width) => ((sidebar.style.width = width + 'px'), await frame());
			const rest = () => new Promise((done) => setTimeout(done, 900));
			// On from the window's own clock: a change before this test was at it.
			spent = Performance.prototype.now.call(performance) + 1000;
			try {
				// Once: every page has its size in that frame, and none a size of its own.
				await wide(240);
				const once = { off: off(), styles: styles() };
				spent += 1000;
				// At each frame: what the app itself takes is known first.
				for (let w = 241; w <= 252; w++) await wide(w);
				const quickly = off();
				let laidOut = 0;
				const observer = new ResizeObserver(() => (laidOut++, (spent += 30)));
				observer.observe(slow);
				for (let w = 253; w <= 272; w++) await wide(w);
				laidOut = 0;
				const steps = [];
				for (const w of [300, 340, 380, 420]) await wide(w), steps.push(over(quick));
				const during = { steps, laidOut, waits: over(slow) > 40, edge: slow.parentElement.querySelector('[data-sd-pane-edge][data-on]')?.dataset.sdPaneEdge };
				await rest();
				const rested = { off: off(), laidOut, styles: styles(), edge: !!document.querySelector('[data-sd-pane-edge][data-on]') };
				observer.disconnect();
				// Folded at once, a moment later: no page is left cut.
				spent += 1000;
				await wide(200);
				return { once, quickly, during, rested, folded: { off: off(), styles: styles() } };
			} finally {
				sidebar.style.width = '';
				await rest();
			}
		`);
		expect(r).toEqual({
			once: { off: 0, styles: '' },
			quickly: 0,
			during: { steps: [0, 0, 0, 0], laidOut: 0, waits: true, edge: 'right' },
			rested: { off: 0, laidOut: expect.any(Number), styles: '', edge: false },
			folded: { off: 0, styles: '' },
		});
	});

	test('the line pressed right after the room has changed, another tab shown since: no page keeps a size of its own', async () => {
		const [a, b] = await two();
		await app.eval(`(window.__tabs.focus(window.__tabs.panes.panes[0].id), true)`);
		const c = await open('/kept/c');
		expect(await shown()).toEqual(expect.arrayContaining([b, c]));
		const r = await line<Record<string, unknown>>(`
			const sidebar = document.querySelector('.sidebar');
			const styles = () => [...document.querySelectorAll('[data-sd-pane-page]')].map((page) => page.style.cssText).join('');
			try {
				for (let w = 210; w <= 240; w += 5) (sidebar.style.width = w + 'px'), await frame();
				const during = styles() !== '';
				window.__tabs.activate('${a}');
				for (let i = 0; i < 300 && document.getElementById('app-panel-${a}').hidden; i++) await new Promise((done) => setTimeout(done, 2));
				at('pointerdown', 0);
				await frame();
				at('pointerup', 0, 0);
				await effects();
				return { during, after: styles(), off: off() };
			} finally {
				sidebar.style.width = '';
				await new Promise((done) => setTimeout(done, 600));
			}
		`);
		expect(r).toEqual({ during: true, after: '', off: 0 });
	});

	test('one route in two panes: each its url, params, data and form, also once one has navigated', async () => {
		const [a, b] = await two();
		expect([await state(a), await state(b)]).toEqual([
			['/kept/a', 'a', 'a', 'a', '/kept/[id]', '-', '-', '-'],
			['/kept/b', 'b', 'b', 'b', '/kept/[id]', '-', '-', '-'],
		]);
		await click(a, '.send');
		await until(async () => (await state(a))![5] === 'a', 'its form');
		expect((await text(a, '.state'))!.split(' ').slice(5).join(' ')).toBe('a from a -');
		expect((await state(b))![5]).toBe('-');
		// The same ids twice in the window: a label is for the field of its own page.
		for (const id of [b, a, b]) {
			await click(id, 'label');
			expect(await inTab(id, `document.activeElement === el.querySelector('.text')`)).toBe(true);
		}
		await click(b, '.next');
		await until(async () => (await text(b, 'h1')) === 'b-next', 'the link');
		expect([(await state(a))![0], (await state(b))![0], (await state(a))![5]]).toEqual(['/kept/a', '/kept/b-next', 'a']);
	});

	test('a link, goto() and Back move the pane they are for', async () => {
		const [a, b] = await two();
		// Pressed in the pane without the focus: it has it before its link goes.
		await inTab(a, `(el.querySelector('.next').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })), true)`);
		expect((await panes()).find((p) => p.focused)!.active).toBe(a);
		expect(await at()).toBe('/kept/a');
		await click(a, '.next');
		await until(async () => (await text(a, 'h1')) === 'a-next', 'the link');
		expect([(await state(b))![0], await at()]).toEqual(['/kept/b', '/kept/a-next']);
		await app.eval('(history.back(), true)');
		await until(async () => (await text(a, 'h1')) === 'a', 'Back');
		expect((await state(b))![0]).toBe('/kept/b');
		// Asked in A, the focus in B by the time it goes.
		await click(a, '.late');
		await app.eval(`(window.__tabs.focus('${(await panes()).find((p) => p.active === b)!.id}'), true)`);
		await until(async () => (await text(a, 'h1')) === 'a-late', 'the late goto()');
		expect([(await state(b))![0], await at()]).toEqual(['/kept/b', '/kept/b']);
		// The sidebar's link: the pane in focus.
		await app.eval(`(document.querySelector('nav.sidebar a[href="/threads/2"]').click(), true)`);
		await until(async () => (await at()) === '/threads/2', 'the sidebar');
		expect((await state(a))![0]).toBe('/kept/a-late');
		expect(await app.eval(`window.__tabs.get('${b}').path`)).toBe('/threads/2');
	});

	test('the focus from a pane to another: no load, and its keys', async () => {
		const [a, b] = await two();
		const before = await requests();
		await inTab(a, `(el.querySelector('.text').focus(), true)`);
		await until(async () => (await at()) === '/kept/a', 'the address follows');
		await app.eval(`(document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true })), true)`);
		await until(async () => (await text(a, '.keys')) === '1', 'its keys');
		expect(await text(b, '.keys')).toBe('0');
		expect([await text(a, '.tab'), await text(b, '.tab')]).toEqual(['true true', 'true false']);
		expect([await requests(), await app.eval('document.title')]).toEqual([before, 'Kept a']);
		// Two fields with one id: a label is for its own.
		await inTab(b, `(el.querySelector('label').click(), true)`);
		expect(await inTab(b, `document.activeElement === el.querySelector('.text')`)).toBe(true);
	});

	test('refreshAll(): every page on screen too, `page.state` kept', async () => {
		const a = await open('/kept/a');
		const b = await open('/kept/b', { split: 'right' });
		await click(b, '.note');
		await until(async () => (await state(b))?.[7] === 'noted', 'its state');
		const loads = async () => [Number(await text(a, '.loads')), Number(await text(b, '.loads'))];
		const [one, two] = await loads();
		await app.eval(`window.__refreshAll()`);
		await until(async () => (await loads()).join() === [one! + 1, two! + 1].join(), 'both again');
		expect((await state(b))?.[7]).toBe('noted');
	});

	test('invalidateAll(): every page on screen, the layout once', async () => {
		const [a, b] = await two();
		const [la, lb] = [Number(await text(a, '.loads')), Number(await text(b, '.loads'))];
		const layout = Number((await text(b, '.greeting'))!.split(' ').at(-1));
		await app.eval(`window.__invalidateAll().then(() => true)`);
		expect([Number(await text(a, '.loads')), Number(await text(b, '.loads'))]).toEqual([la + 1, lb + 1]);
		expect([await text(a, '.greeting'), await text(b, '.greeting')]).toEqual(Array(2).fill(`Hello from the layout, load ${layout + 1}`));
	});

	test("the layout's menu is over the panes; a page's fixed and z-index stay in its pane; a modal dialog is over them all", async () => {
		const [a, b] = await two();
		const over = await app.eval(`(() => {
			const menu = document.querySelector('.menu');
			menu.open = true;
			const r = menu.querySelector('p').getBoundingClientRect();
			const panel = document.getElementById('app-panel-${a}').getBoundingClientRect();
			const x = Math.max(r.left, panel.left) + 5;
			const top = document.elementFromPoint(x, r.top + r.height / 2);
			const result = [x < r.right && x > panel.left, menu.contains(top)];
			menu.open = false;
			return result;
		})()`);
		expect(over).toEqual([true, true]);
		const [fixed, pane] = [await inTab<number>(a, `el.querySelector('.fixed').getBoundingClientRect().right`), await box(a)];
		expect(Math.abs(fixed - (pane.x + pane.width))).toBeLessThan(20);
		await click(b, '.open');
		expect(await app.eval(`(() => { const r = document.getElementById('app-panel-${a}').getBoundingClientRect(); return document.elementFromPoint(r.x + 20, r.y + 20)?.tagName; })()`)).toBe('DIALOG');
		await inTab(b, `(el.querySelector('dialog').close(), true)`);
	});

	test('in a module: the tab in focus, or the one asked before a wait', async () => {
		const [a, b] = await two();
		expect(await app.eval('window.__module.pathInModule()')).toBe('/kept/b');
		await inTab(a, `(el.querySelector('.text').focus(), void window.__module.laterInModule('/kept/later'), true)`);
		await inTab(b, `(el.querySelector('.text').focus(), true)`);
		await until(async () => (await text(a, 'h1')) === 'later', 'the tab it was asked in');
		expect([(await state(b))![0], await at()]).toEqual(['/kept/b', '/kept/b']);
	});

	test('a keepAlive route has its own web view beside them, and they keep their pages', async () => {
		const [a] = await two();
		await click(a, '.count');
		const live = await app.eval<string>(`window.__tabs.open('/live').id`);
		await until(async () => (await at()) === '/live' && (await shown()).length === 1, 'its view', 15_000);
		expect(await app.platform<boolean>('view', 'isVisible', { id: `app-${live}` }).catch(() => true)).toBe(true);
		await activate(a);
		expect([await text(a, '.count'), await at()]).toEqual(['1', '/kept/a']);
		await app.eval(`(window.__tabs.close('${live}'), true)`);
	}, 30_000);

	test("the last tab of a pane closed: the other has the room, its page as it was", async () => {
		const [a, b] = await two();
		await inTab(a, `(el.querySelector('.text').value = 'typed', true)`);
		await app.eval(`(window.__tabs.close('${b}'), true)`);
		await until(async () => (await panes()).length === 1 && (await shown()).join() === a, 'one pane');
		expect([await inTab(a, `el.querySelector('.text').value`), await at()]).toEqual(['typed', '/kept/a']);
	});
});

test('the window reloaded: its tabs, the one in front loaded; Back goes on through them', async () => {
	const a = await open('/kept/a');
	const b = await open('/kept/b');
	await click(b, '.next');
	await until(async () => (await text(b, 'h1')) === 'b-next', 'the link');
	await Bun.sleep(700); // saved
	await app.eval(`(window.__before = true, setTimeout(() => location.reload(), 10), true)`);
	await until(() => app.eval<boolean>(`!window.__before && !!window.__tabs?.retained?.ready && !!window.__tabs.window`), 'loaded again', 20_000);
	await until(async () => (await shown()).join() === b && (await text(b, 'h1')) === 'b-next', 'its tab');
	expect((await panes())[0]!.tabs).toContain(a);
	expect(await app.eval(`document.getElementById('app-panel-${a}') === null`)).toBe(true);
	await app.eval(`(history.back(), true)`);
	await until(async () => (await at()) === '/kept/b' && (await text(b, 'h1')) === 'b', 'Back in the tab');
	await app.eval(`(history.back(), true)`);
	await until(async () => (await at()) === '/kept/a' && (await shown()).join() === a && (await text(a, 'h1')) === 'a', 'Back to the tab before');
	await app.eval(`(history.go(2), true)`);
	await until(async () => (await at()) === '/kept/b-next' && (await text(b, 'h1')) === 'b-next', 'and forward');
}, 60_000);

test('at the next launch: the panes and their tabs, the pages on screen loaded, the others when shown', async () => {
	const a = await open('/kept/a');
	const hidden = await open('/kept/hidden');
	await activate(a);
	const b = await open('/kept/b', { split: 'right' });
	await until(async () => (await shown()).length === 2, 'both');
	await Bun.sleep(700); // saved
	await app.close();
	await start();
	await until(async () => (await shown()).length === 2 && (await text(a, 'h1')) === 'a' && (await text(b, 'h1')) === 'b', 'both back', 20_000);
	expect((await panes()).map((p) => p.tabs)).toEqual([[a, hidden], [b]].map((ids) => expect.arrayContaining(ids)) as never);
	expect(await app.eval(`!!document.getElementById('app-panel-${hidden}')`)).toBe(false);
	expect(await at()).toBe('/kept/b');
	await activate(hidden);
	expect(await text(hidden, 'h1')).toBe('hidden');
}, 120_000);
