// What a frame takes while the line or the sidebar is dragged, on two pages made of containers one in the other.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { launch, type AppHandle } from 'kitop/test';
let app: AppHandle;
beforeAll(async () => {
	app = await launch({ env: { VITE_PANES_RETAIN: '1' } });
	await app.waitFor(() => !!(globalThis as any).__tabs?.retained?.ready && !!(globalThis as any).__tabs?.window, { timeout: 60_000 });
}, 90_000);
afterAll(() => app?.close(), 20_000);

test('a frame', async () => {
	const ids: string[] = [];
	for (const [path, opts] of [['/kept/a', {}], ['/kept/b', { split: 'right' }]] as const) ids.push(await app.eval<string>(`window.__tabs.open('${path}', ${JSON.stringify({ reuse: false, ...opts })}).id`));
	await Bun.sleep(1500);
	console.log(await app.eval<string>(`navigator.userAgent + ' ' + innerWidth + 'x' + innerHeight + ' @' + devicePixelRatio`));
	await app.eval(`(() => {
		// As an app's stylesheet is: many rules, of which few are for this page.
		let css = '.card{container-type:inline-size;border:1px solid #8884;border-radius:10px;padding:10px;box-shadow:0 1px 3px #0002;background:#fff}.stack{container:stack/inline-size}.grid{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(220px,1fr))}.row{display:flex;gap:8px;align-items:center;padding:4px 0;border-bottom:1px solid #8883}.row>*{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}';
		for (let i = 0; i < 60; i++) css += '@container (min-width:' + (120 + i * 20) + 'px){.at-' + i + '{padding-left:' + (i % 9) + 'px;gap:' + (i % 5) + 'px}}';
		css += '*,::before,::after{' + Array.from({ length: 45 }, (_, i) => '--tw-' + i + ':' + (i % 3 ? '0 0 #0000' : ' ')).join(';') + '}';
		for (let i = 0; i < 12; i++) css += '.row>*:not(.q' + i + '){--tw-' + i + ':' + i + 'px;outline-offset:var(--tw-' + i + ');box-shadow:var(--tw-' + (i + 13) + '),var(--tw-' + (i + 14) + ')}';
		for (let i = 0; i < 3000; i++) css += '.u-' + i + ':not(.x) > .v-' + i % 40 + ', .w-' + i + ' .z{margin:' + i % 7 + 'px;color:rgb(' + i % 255 + ',0,0)}';
		document.head.appendChild(document.createElement('style')).textContent = css;
		for (const id of ${JSON.stringify(ids)}) {
			const page = document.getElementById('app-panel-' + id);
			let html = '<div class="stack"><div class="grid">', n = 0;
			for (let c = 0; c < 18; c++) {
				html += '<div class="card at-' + (n++ % 60) + '"><div class="stack"><h3>Card ' + c + '</h3><div class="card">';
				for (let r = 0; r < 9; r++) html += '<div class="row at-' + (n++ % 60) + '"><span>Row ' + r + ' of the card</span><b class="v-' + n % 40 + '">' + n * 37 + '</b><i>some words here</i></div>';
				html += '</div></div></div>';
			}
			page.innerHTML = html + '</div></div>';
		}
		return true;
	})()`);
	await Bun.sleep(500);
	const run = (what: string, look: string) =>
		app.eval<any>(`(async () => {
			globalThis.__setResize?.('${look}');
			const pages = ${JSON.stringify(ids)}.map((id) => document.getElementById('app-panel-' + id));
			const el = document.querySelector('[data-sd-splitter]'), from = el.getBoundingClientRect(), sidebar = document.querySelector('.sidebar');
			const at = (type, dx, buttons = 1) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 9, button: 0, buttons, clientX: from.left + dx, clientY: from.top + 40 }));
			const line = ${what === 'line'};
			const ms = [], every = [];
			let follows = 0, last = 0, pressed = performance.now();
			if (line) at('pointerdown', 0);
			pressed = performance.now() - pressed;
			const N = 90;
			for (let i = 1; i <= N; i++) {
				const dx = Math.round(110 * Math.sin((i / N) * 2 * Math.PI));
				if (line) at('pointermove', dx);
				else sidebar.style.width = 200 + Math.abs(dx) + 'px';
				await new Promise((done) => requestAnimationFrame((t) => {
					if (last) every.push(t - last);
					last = t;
					const start = performance.now();
					setTimeout(() => (ms.push(performance.now() - start), done()));
				}));
				if (pages.every((p) => Math.abs(p.getBoundingClientRect().width - p.parentElement.getBoundingClientRect().width) < 1)) follows++;
			}
			let released = performance.now();
			if (line) at('pointerup', 0, 0), await null, await null, document.body.getBoundingClientRect();
			else sidebar.style.width = '';
			released = performance.now() - released;
			await new Promise((done) => setTimeout(done, 900));
			const mid = (list, q) => +[...list].sort((a, b) => a - b)[Math.floor(list.length * q)].toFixed(1);
			return { press: +pressed.toFixed(1), frame: [mid(ms, 0.5), mid(ms, 0.95)], between: [mid(every, 0.5), mid(every, 0.95)], follows: Math.round((follows / N) * 100) + '%', release: +released.toFixed(1), left: pages.map((p) => p.style.cssText).join('') };
		})()`);
	console.log('elements', await app.eval(`document.getElementById('app-panel-${ids[0]}').querySelectorAll('*').length`));
	for (const look of ['fade', 'live'])
		for (const what of ['line', 'room']) {
			await run(what, look);
			console.log(look, what, JSON.stringify(await run(what, look)));
		}
	expect(true).toBe(true);
});
