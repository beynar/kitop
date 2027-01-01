// A link dragged onto the tabs, with the real mouse: the system's own drag, which moves the pointer of the computer
// (CI, or DESKTOP_TEST_MOUSE=1). The app built with VITE_PANES_RETAIN=1, or with VITE_PANES_SPLIT=0 for its one bar.
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdirSync } from 'node:fs';
import { launch, type AppHandle } from 'kitop/test';
import { escape, glide, move, press, release } from '../../../packages/shell/test/mouse.ts';

const on = !!(process.env.DESKTOP_TEST_MOUSE || process.env.CI);
const split = process.env.VITE_PANES_SPLIT !== '0';
const [inPanes, inOneBar] = [test.skipIf(!on || !split), test.skipIf(!on || split)];
/** A folder for what the screen shows in the middle of each drag. */
const shots = process.env.LINK_DRAG_SHOTS;

let app: AppHandle;
type Point = { x: number; y: number };
type Pane = { id: string; tabs: string[]; active: string; page: string };
const js = <T>(code: string) => app.eval<T>(code);
const panes = () => js<Pane[]>(`window.__tabs.panes.panes.map((p) => ({ id: p.id, tabs: p.tabs.map((t) => window.__tabs.get(t).path), active: window.__tabs.get(p.active)?.path, page: '#app-panel-' + p.active }))`);
const paths = () => js<string[]>(`window.__tabs.items.map((t) => t.path)`);
const until = async (check: () => Promise<unknown>, what: string, ms = 8000) => {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(30)) if (await check().catch(() => false)) return;
	throw new Error(`timed out: ${what} (${JSON.stringify(await js(`({ paths: window.__tabs.items.map((t) => t.path), log: window.__drags })`).catch(String))})`);
};
/** Where the page is on the screen: as it says of a real move. */
let origin: Point;
const find = async () => {
	const { bounds } = await app.platform<{ bounds: Point & { width: number; height: number } }>('window', 'getInfo');
	await js(`(addEventListener('mousemove', (e) => (window.__moved = { x: e.screenX - e.clientX, y: e.screenY - e.clientY, at: [e.clientX, e.clientY] })), true)`);
	const at = { x: Math.round(bounds.x + 90), y: Math.round(bounds.y + bounds.height - 120) };
	await until(async () => {
		move({ x: at.x + Math.round(Math.random() * 6), y: at.y });
		await Bun.sleep(150);
		return js('!!window.__moved');
	}, 'the mouse over the window');
	move(at);
	await Bun.sleep(300);
	const { at: client } = await js<{ at: [number, number] }>('window.__moved');
	origin = { x: at.x - client[0], y: at.y - client[1] };
};
/** A point of what a selector finds: `x` and `y` as parts of its box, moved by `dx` and `dy`. */
const point = async (selector: string, { x = 0.5, y = 0.5, dx = 0, dy = 0 } = {}): Promise<Point> => {
	const r = await js<{ x: number; y: number; width: number; height: number }>(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.left, y: r.top, width: r.width, height: r.height }; })()`);
	return { x: Math.round(origin.x + r.x + r.width * x + dx), y: Math.round(origin.y + r.y + r.height * y + dy) };
};
const body = (pane: Pane, at: Parameters<typeof point>[1] = {}) => point(`[data-sd-pane="${pane.id}"] > [data-sd-pane-body]`, at);
/** Where it would land, and what's drawn there. */
const landing = () => js<any>(`(({ panes, barDrop }) => ({ ...(panes ? panes.drop : barDrop && { kind: 'bar', index: barDrop.index }), line: !!document.querySelector('[data-sd-tab-drop]') }))(window.__tabs)`);
const shot = (name: string) => {
	if (!shots) return;
	mkdirSync(shots, { recursive: true });
	const file = `${shots}/${name.replace(/\W+/g, '-')}.png`;
	if (process.platform === 'darwin') Bun.spawnSync(['screencapture', '-x', '-C', file]);
	else if (process.platform === 'linux') Bun.which('import') && Bun.spawnSync(['import', '-window', 'root', file]);
	else Bun.spawnSync(['powershell', '-Command', `Add-Type -AssemblyName System.Windows.Forms,System.Drawing; $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds; $i = New-Object System.Drawing.Bitmap $b.Width, $b.Height; [System.Drawing.Graphics]::FromImage($i).CopyFromScreen(0, 0, 0, 0, $i.Size); $i.Save('${file}')`]);
};
const ended = async () => {
	await until(() => js(`window.__drags.some((d) => d === 'drop' || d === 'dragend')`), 'the end of the drag');
	await Bun.sleep(300);
};
/** Goes there, and waits for the page to have heard of it: a busy computer is late. */
const carry = async (to: Point) => {
	await js('((window.__at = null), true)');
	await glide(to);
	const [x, y] = [to.x - origin.x, to.y - origin.y];
	await until(() => js(`!!window.__at && Math.hypot(window.__at[0] - ${x}, window.__at[1] - ${y}) < 4`), 'the drag where the pointer is');
	await Bun.sleep(350);
};
/** From a link to a point, there for a moment, then let go: what was said of it while it was there. */
const drag = async (link: string, to: Point, { then = async () => release() as unknown, name = '' } = {}) => {
	await js(`(window.__drags = [], true)`);
	await press(await point(link, { x: 0.4 }));
	await carry(to);
	const seen = await landing();
	if (name) shot(name);
	await then();
	await ended();
	expect(await js(`({ drop: window.__tabs.panes?.drop ?? window.__tabs.barDrop ?? null, line: !!document.querySelector('[data-sd-tab-drop], [data-sd-link-drag]') })`)).toEqual({ drop: null, line: false });
	return seen;
};
const sidebar = (path: string) => `.sidebar a[href="${path}"]`;

beforeAll(async () => {
	if (!on) return;
	app = await launch(process.env.PANES_APP ? { app: process.env.PANES_APP } : {}); // Windows: built on another system
	await app.waitFor(() => !!(globalThis as any).__tabs?.window && (!(globalThis as any).__tabs.retains || (globalThis as any).__tabs.retained.ready), { timeout: 60_000 });
	await app.platform('window', 'setBounds', { x: 60, y: 60, width: 900, height: 640 });
	await app.platform('window', 'focus');
	await Bun.sleep(800);
	// What the system's drag says to the page, and the picture it's given.
	await js(`(() => {
		window.__drags = [];
		for (const type of ['dragstart', 'drop', 'dragend']) addEventListener(type, () => window.__drags.push(type), true);
		for (const type of ['dragenter', 'dragover']) addEventListener(type, (e) => (window.__at = [e.clientX, e.clientY]), true);
		addEventListener('click', () => window.__clicks++, true);
		// WebKit takes the picture of an element to drag, not of a link.
		addEventListener('dragstart', (e) => (window.__drawn = 'chrome' in window || getComputedStyle(e.target).getPropertyValue('-webkit-user-drag') === 'element'), true);
		const draw = DataTransfer.prototype.setDragImage;
		DataTransfer.prototype.setDragImage = function (image, ...at) { window.__image = image.textContent; return draw.call(this, image, ...at); };
		return true;
	})()`);
	await find();
}, 90_000);
afterAll(() => app?.close(), 20_000);
beforeEach(async () => {
	if (!on) return;
	release();
	await js(`(removeEventListener('dragstart', window.__no), true)`);
	if (split) {
		await js(`(window.__setDragLinks(), window.__tabs.open('/kept/a', { reuse: false }), window.__tabs.closeOthers(window.__tabs.activeId), window.__tabs.open('/kept/b', { reuse: false, split: 'right' }), true)`);
		await until(async () => (await panes()).length === 2 && js(`document.querySelectorAll('[data-sd-retained]:not([hidden]) h1').length === 2`), 'two panes');
	} else {
		await js(`(window.__tabs.open('/kept/a', { reuse: false }), window.__tabs.closeOthers(window.__tabs.activeId), true)`);
		await until(() => js(`location.pathname === '/kept/a' && !!document.querySelector('.kept h1')`), 'the first tab');
		await js(`(window.__tabs.open('/kept/b', { reuse: false }), true)`);
		await until(async () => (await paths()).length === 2 && js(`[...document.querySelectorAll('.kept h1')].find((h) => h.checkVisibility())?.textContent === 'b'`), 'two tabs');
	}
	await js(`(document.querySelectorAll('.text').forEach((field) => (field.value = 'typed')), window.__drags = [], true)`);
	await Bun.sleep(200);
}, 30_000);

inPanes('onto a bar: a tab where the line is, in front, and the page it was let go over stays', async () => {
	const [left] = await panes();
	const at = await point(`[data-sd-pane="${left!.id}"] [role=tab]`, { x: 0.2 });
	expect(await drag(sidebar('/threads/2'), at, { name: 'bar' })).toMatchObject({ kind: 'bar', pane: left!.id, index: 0, line: true });
	expect(await js<string>('window.__image')).toBe('Usage limits');
	expect(await panes()).toMatchObject([{ tabs: ['/threads/2', '/kept/a'], active: '/threads/2' }, { tabs: ['/kept/b'] }]);
	// After it, this time.
	await drag(sidebar('/threads/3'), await point(`[data-sd-pane="${left!.id}"] [role=tab]:last-of-type`, { x: 0.9 }));
	expect((await panes())[0]).toMatchObject({ tabs: ['/threads/2', '/kept/a', '/threads/3'], active: '/threads/3' });
	expect(await js('window.__drawn')).toBe(true);
});

inPanes('onto a side of a pane: a new pane there', async () => {
	const [, right] = await panes();
	expect(await drag(sidebar('/threads/1'), await body(right!, { y: 0.85 }), { name: 'side' })).toMatchObject({ kind: 'side', pane: right!.id, zone: 'bottom' });
	expect(await panes()).toMatchObject([{ tabs: ['/kept/a'] }, { tabs: ['/kept/b'], active: '/kept/b' }, { tabs: ['/threads/1'], active: '/threads/1' }]);
});

inPanes("onto the window's edge: a pane beside them all", async () => {
	expect(await drag(sidebar('/threads/1'), await point('[data-sd-panes]', { x: 1, dx: -8 }), { name: 'edge' })).toMatchObject({ kind: 'root', zone: 'right' });
	expect(await panes()).toMatchObject([{ tabs: ['/kept/a'] }, { tabs: ['/kept/b'] }, { tabs: ['/threads/1'] }]);
});

inPanes('a link of a page, onto the middle of a pane: a tab there, in front, and neither page moves', async () => {
	const [left, right] = await panes();
	expect(await drag(`${left!.page} .next`, await body(right!, { y: 0.45 }), { name: 'middle' })).toMatchObject({ kind: 'center', pane: right!.id });
	expect(await panes()).toMatchObject([{ tabs: ['/kept/a'], active: '/kept/a' }, { tabs: ['/kept/b', '/kept/a-next'], active: '/kept/a-next' }]);
	expect(await js(`[...document.querySelectorAll('.text')].map((f) => f.value).sort()`)).toEqual(['', 'typed', 'typed']);
});

inPanes('a press that moves a little is still a click', async () => {
	const settled = (path: string) => until(async () => (await panes())[1]!.active === path, path);
	await js('((window.__clicks = 0), true)');
	for (const [path, rest] of [['/threads/1', 0], ['/threads/2', 400]] as const) {
		const from = await point(sidebar(path), { x: 0.4 });
		await press(from);
		await glide({ x: from.x + 9, y: from.y + 2 }, 3);
		await Bun.sleep(rest);
		release();
		await settled(path);
		await Bun.sleep(700);
	}
	// For a page that drags nothing.
	await js(`(window.__no = (e) => e.preventDefault(), addEventListener('dragstart', window.__no), true)`);
	const from = await point(sidebar('/threads/3'), { x: 0.4 });
	await press(from);
	await glide({ x: from.x + 9, y: from.y + 2 }, 3);
	release();
	await settled('/threads/3');
	await Bun.sleep(300);
	const clicks = () => js<number>('window.__clicks');
	expect(await clicks()).toBe(3);
	// Gone away and back: it isn't one any more.
	const back = await point(sidebar('/threads/4'), { x: 0.4 });
	await press(back);
	await glide({ x: back.x + 120, y: back.y }, 8);
	await glide(back, 8);
	release();
	await Bun.sleep(500);
	// Chromium makes a click of it, as on any page.
	if (process.platform !== 'win32') expect([await clicks(), (await panes())[1]!.active]).toEqual([3, '/threads/3']);
	const before = [await clicks(), (await panes())[1]!.active];
	await js(`(removeEventListener('dragstart', window.__no), true)`);
	// Thrown to nowhere, before the system had a word of it.
	await press(await point(sidebar('/threads/2'), { x: 0.4 }));
	await glide(await point('.sidebar', { y: 0.95 }), 2);
	release();
	await Bun.sleep(900);
	expect([await clicks(), (await panes())[1]!.active]).toEqual(before);
	expect(await panes()).toMatchObject([{ tabs: ['/kept/a'] }, { tabs: [before[1]] }]);
	expect(await js(`document.querySelectorAll('.sidebar [style]').length`)).toBe(0);
});

inPanes('Escape, and a drop beside the panes: nothing', async () => {
	const [left, right] = await panes();
	const before = await panes();
	expect(await drag(sidebar('/threads/1'), await body(right!), { then: async () => (escape(), await Bun.sleep(700), release()) })).toMatchObject({ kind: 'center' });
	expect(await panes()).toEqual(before);
	// Over the panes, then back to the sidebar.
	await press(await point(sidebar('/threads/1'), { x: 0.4 }));
	await carry(await body(left!, { x: 0.2 }));
	expect(await landing()).toMatchObject({ kind: 'side' });
	await carry(await point('.sidebar', { y: 0.95 }));
	expect(await landing()).toEqual({ line: false });
	release();
	await Bun.sleep(700);
	expect([await panes(), await js('location.pathname')]).toEqual([before, '/kept/b']);
});

inPanes('what takes links in a page keeps them: a place of its own, a field; its bar is still the tabs’', async () => {
	const [, right] = await panes();
	const { page } = right!;
	await js(`(() => {
		const folder = Object.assign(document.createElement('div'), { className: 'folder', textContent: 'A folder' });
		folder.style.cssText = 'height:120px;background:#8883';
		document.querySelector('${page} h1').after(folder);
		folder.addEventListener('dragover', (e) => e.preventDefault());
		folder.addEventListener('drop', (e) => (e.preventDefault(), e.stopPropagation(), window.__drags.push('folder')));
		return true;
	})()`);
	const before = await panes();
	expect(await drag(sidebar('/threads/1'), await point(`${page} .folder`), { name: 'folder' })).toEqual({ line: false });
	expect(await js('window.__drags')).toContain('folder');
	expect(await drag(sidebar('/threads/1'), await point(`${page} .text`))).toEqual({ line: false });
	expect(await panes()).toEqual(before);
	expect(await js<string>(`document.querySelector('${page} .text').value`)).toContain('/threads/1');
	// Beside them in that page, and over its bar.
	expect(await drag(sidebar('/threads/1'), await body(right!, { y: 0.9 }))).toMatchObject({ kind: 'side', zone: 'bottom' });
});

inPanes('let go before the page said it takes the link: it has it, and no tab opens', async () => {
	const before = await panes();
	const seen = (rest: number) => js<string[]>(`(async () => {
		const page = document.querySelector('${before[1]!.page}'), link = document.querySelector('${sidebar('/threads/1')}');
		const folder = page.querySelector('h1').appendChild(Object.assign(document.createElement('b'), { textContent: 'folder' }));
		const seen = [];
		folder.addEventListener('dragover', (e) => e.preventDefault());
		folder.addEventListener('drop', (e) => (e.preventDefault(), seen.push('folder')));
		const dataTransfer = new DataTransfer();
		const say = (type, on, x, y) => on.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer, clientX: x, clientY: y }));
		const r = page.getBoundingClientRect();
		say('dragstart', link, 50, 200);
		say('dragenter', page.querySelector('.tall'), r.left + r.width / 2, r.top + r.height / 2);
		say('dragover', page.querySelector('.tall'), r.left + r.width / 2, r.top + r.height / 2);
		seen.push(window.__tabs.panes.drop?.kind);
		say('dragenter', folder, r.left + r.width / 2, r.top + r.height / 2);
		if (${rest}) await new Promise((done) => setTimeout(done, ${rest}));
		say('drop', folder, r.left + r.width / 2, r.top + r.height / 2);
		say('dragend', link, 0, 0);
		folder.remove();
		return seen;
	})()`);
	// On Linux, one that rests where it just came in is told nothing more.
	for (const rest of [0, 200]) {
		expect(await seen(rest)).toEqual(['center', 'folder']);
		await Bun.sleep(200);
		expect(await panes()).toEqual(before);
	}
});

inPanes('the app says which links, and what they open', async () => {
	// The tabs are as they were, one just opened too, though the option changed.
	await js(`(window.__tabs.open('/threads/4', { background: true }), window.__setDragLinks((link) => (link.pathname === '/threads/2' ? null : link.pathname + '?dragged')), true)`);
	await Bun.sleep(600);
	const before = await panes();
	expect(before).toMatchObject([{ tabs: ['/kept/a'] }, { tabs: ['/kept/b', '/threads/4'] }]);
	const [left, right] = before;
	expect(await drag(sidebar('/threads/2'), await body(right!))).toEqual({ line: false });
	expect(await panes()).toEqual(before);
	await drag(sidebar('/threads/3'), await body(left!));
	expect((await panes())[0]).toMatchObject({ active: '/threads/3?dragged' });
});

inPanes('with Pragmatic drag and drop: the sidebar reorders, a folder takes, the tabs open the rest', async () => {
	const built = await Bun.build({ entrypoints: [`${import.meta.dir}/pragmatic.ts`], target: 'browser', format: 'iife' });
	await js(`(() => { ${await built.outputs[0]!.text()}; return true; })()`);
	const [, right] = await panes();
	const { page } = right!;
	await js(`(() => {
		const folder = Object.assign(document.createElement('div'), { className: 'folder', textContent: 'A folder' });
		folder.style.cssText = 'height:120px;background:#8883';
		document.querySelector('${page} h1').after(folder);
		window.__stop = window.__pragmatic.start(document.querySelector('${sidebar('/threads/2')}'), { row: document.querySelector('${sidebar('/threads/4')}'), folder });
		return true;
	})()`);
	const heard = () => js<string[]>('window.__pragmatic.heard.splice(0)');
	const before = await panes();
	expect(await drag(sidebar('/threads/2'), await point(sidebar('/threads/4')))).toEqual({ line: false });
	expect((await heard()).at(-1)).toBe('dropped on row');
	expect(await drag(sidebar('/threads/2'), await point(`${page} .folder`))).toEqual({ line: false });
	expect((await heard()).at(-1)).toBe('dropped on folder');
	expect(await panes()).toEqual(before);
	expect(await drag(sidebar('/threads/2'), await body(right!, { y: 0.9 }), { name: 'pragmatic' })).toMatchObject({ kind: 'side', zone: 'bottom' });
	expect(await js('window.__drawn')).toBe(true);
	expect((await heard()).at(-1)).toBe('dropped on nothing');
	expect(await panes()).toMatchObject([{ tabs: ['/kept/a'] }, { tabs: ['/kept/b'] }, { tabs: ['/threads/2'] }]);
	expect(await js('(window.__stop(), location.pathname)')).toBe('/threads/2');
});

inPanes('the pointer moving over one place writes nothing in the page: a heavy one is not laid out again', async () => {
	const [, right] = await panes();
	await press(await point(sidebar('/threads/1'), { x: 0.4 }));
	await carry(await body(right!, { x: 0.45, y: 0.45 }));
	await js(`(window.__writes = [], window.__watch = new MutationObserver((all) => window.__writes.push(...all.map((m) => m.type + ' ' + m.target.nodeName + ' ' + m.attributeName))), window.__watch.observe(document, { subtree: true, childList: true, attributes: true, characterData: true }), window.__seen = 0, addEventListener('dragover', () => window.__seen++, true), true)`);
	await glide(await body(right!, { x: 0.55, y: 0.55 }), 40);
	await Bun.sleep(200);
	const { writes, seen } = await js<{ writes: string[]; seen: number }>('(window.__watch.disconnect(), { writes: window.__writes, seen: window.__seen })');
	release();
	await ended();
	expect(seen).toBeGreaterThan(5);
	expect(writes).toEqual([]);
});

inPanes("over a tab in a web view of its own: its page stays", async () => {
	await js(`(window.__tabs.open('/live', { reuse: false }), true)`);
	await until(async () => (await panes())[1]!.active === '/live', 'the live page');
	await Bun.sleep(1500);
	const live = await js<string>('window.__tabs.activeId');
	const [, right] = await panes();
	await press(await point(sidebar('/threads/1'), { x: 0.4 }));
	await glide(await body(right!));
	await Bun.sleep(400);
	shot('own-view');
	release();
	await Bun.sleep(1500);
	expect((await panes())[1]).toMatchObject({ tabs: ['/kept/b', '/live'], active: '/live' });
	expect(await js(`window.__tabs.get('${live}').path`)).toBe('/live');
});

inOneBar('onto the one bar: a tab where the line is, and the page stays', async () => {
	expect(await drag(sidebar('/threads/2'), await point('[data-sd-tabbar] [role=tab]', { x: 0.2 }), { name: 'one-bar' })).toMatchObject({ kind: 'bar', index: 0, line: true });
	expect([await paths(), await js('window.__tabs.active.path')]).toEqual([['/threads/2', '/kept/a', '/kept/b'], '/threads/2']);
	// Over the page: nothing.
	const before = await paths();
	await press(await point(sidebar('/threads/3'), { x: 0.4 }));
	await carry(await point('.panes:not([hidden])', { y: 0.6 }));
	expect(await landing()).toEqual({ line: false });
	release();
	await Bun.sleep(700);
	expect([await paths(), await js('location.pathname')]).toEqual([before, '/threads/2']);
});
