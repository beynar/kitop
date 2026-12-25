// What a page does of itself, on a real Windows runner: an element full screen, the menu of a right-click
// and its spelling, windows that open again at the next launch.
//   WINDOWS_E2E=1 [WINDOWS_APP=<app folder>] bun test --timeout 120000 tests/windows-page.test.ts
import { afterAll, beforeAll, describe, expect } from 'bun:test';
import { launch, type AppHandle } from 'kitop/test';
import pageSuite from '../../../packages/shell/test/platform/fullscreen.ts';
import { APP, driver, log, stopLeftovers, win } from './windows-input.ts';

describe.skipIf(!process.env.WINDOWS_E2E)('windows: what a page does of itself', () => {
	let app: AppHandle;
	const { op, check, until } = driver(() => app);
	const start = async () => {
		app = await launch({ app: APP, timeout: 90_000 });
		await app.waitFor('#counter', { timeout: 30_000 });
	};
	beforeAll(async () => {
		await stopLeftovers();
		await start();
	}, 150_000);
	afterAll(async () => {
		await app?.close().catch(() => {});
	}, 30_000);

	check('the checks of the other systems: packages/shell/test/platform/fullscreen.ts', async () => {
		// A press in it: the app is in front, as when a user asks for full screen.
		await op('window', 'setTitle', { windowId: 0, title: 'E2E page' });
		await win('click', { title: 'E2E page', dx: 40, dy: 300 });
		const failed: unknown[] = [];
		let passed = 0;
		await pageSuite({
			call: (service, name, args = {}) => app.platform(service, name, args).then((value) => ({ ok: true, value }), (e) => ({ ok: false, error: { code: e.code ?? 'internal', message: String(e) } })),
			waitEvent: (name, ms = 3000) => app.nextEvent(name, undefined, ms).catch(() => null),
			check: (name, pass, detail) => (pass ? passed++ : failed.push({ name, detail })),
			sleep: (ms) => Bun.sleep(ms)
		});
		log(`${passed} passed`, JSON.stringify(failed));
		expect(failed).toEqual([]);
		expect(passed).toBeGreaterThan(28);
	}, 120_000);

	/** WebView2's menu on the word in the middle of the page, and what was left of it. */
	const menu = async (args: Record<string, unknown>) => {
		await op('webview', 'setContextMenu', { windowId: 0, ...args });
		await win('right-click', { title: 'E2E page', dx: 200, dy: 200 });
		let seen: { before: string[]; after: string[] } | null = null;
		await until('the menu', async () => !!(seen = await op('webview', '_contextMenuForTesting', { windowId: 0 })), 5000);
		await win('keys', { keys: [0x1b] });
		await Bun.sleep(300);
		return seen!;
	};
	check('the menu of a right-click: without the browser\'s, cut, copy, paste and spelling stay in a field', async () => {
		await op('window', 'setBounds', { windowId: 0, x: 20, y: 20, width: 620, height: 520 });
		await op('window', 'setTitle', { windowId: 0, title: 'E2E page' });
		await app.eval(`(() => { const el = document.createElement('textarea'); el.lang = 'en-US'; el.value = 'mispeling '.repeat(200);
			el.style.cssText = 'position:fixed;inset:0;z-index:9999;font-size:40px;width:100%;height:100%'; document.body.append(el); el.focus(); return true; })()`);
		await Bun.sleep(1500); // the spelling is checked a moment after
		const edit = await menu({ mode: 'none', editMenu: true });
		log('menu in a field', JSON.stringify(edit));
		expect(edit.after).toEqual(expect.arrayContaining(['cut', 'copy', 'paste']));
		expect(edit.after.filter((name) => !['cut', 'copy', 'paste', 'pasteAndMatchStyle', 'pasteAsPlainText', 'spellCheck', 'addToDictionary', 'inspectElement', '-'].includes(name))).toEqual([]);
		expect(edit.before.length).toBeGreaterThan(edit.after.length);
		expect([edit.after[0], edit.after.at(-1)]).not.toContain('-');
		expect(await op('webview', 'getContextMenu', { windowId: 0 })).toMatchObject({ mode: 'none', editMenu: true });
		const none = await menu({ mode: 'none', editMenu: false });
		expect(none.after.filter((name) => name !== 'inspectElement')).toEqual([]);
		await op('webview', 'setContextMenu', { windowId: 0, mode: 'default' });
	});

	check('the last window, closed by code: the quit guards are asked, and one keeps it, its veto too', async () => {
		await op('app', 'subscribeQuit', { token: 'last-window', phase: 'quitRequested' });
		await op('window', 'setCloseVeto', { windowId: 0, enabled: true });
		const asked = app.nextEvent('quitRequested', undefined, 5000);
		await op('window', 'close', { windowId: 0 });
		const { requestId, reason } = (await asked) as { requestId: number; reason: string };
		expect(reason).toBe('lastWindowClosed');
		const kept = app.nextEvent('quitCancelled', undefined, 5000);
		await op('app', 'replyQuit', { token: 'last-window', phase: 'quitRequested', requestId, decision: 'cancel' });
		await kept;
		const again = app.nextEvent('willClose', undefined, 5000);
		await app.eval('(setTimeout(() => window.close()), true)');
		await again;
		await op('window', 'setCloseVeto', { windowId: 0, enabled: false });
		await op('app', 'unsubscribeQuit', { token: 'last-window' });
	});

	check('a window opened again at the next launch, where it was', async () => {
		const { windowId } = await op<{ windowId: number }>('window', 'create', { label: 'kept', path: '/?kept=1', restore: true, width: 420, height: 320 });
		await until('it shows', async () => (await op<{ label: string; visible: boolean }[]>('window', 'list')).some((w) => w.label === 'kept' && w.visible));
		await op('window', 'setBounds', { windowId, x: 300, y: 200, width: 500, height: 380 });
		await Bun.sleep(1200);
		const { bounds } = await op('window', 'getBounds', { windowId });
		await app.close();
		await stopLeftovers();
		await start();
		const row = async () => (await op<{ label: string; windowId: number; visible: boolean }[]>('window', 'list')).find((w) => w.label === 'kept');
		await until('it is back', async () => !!(await row())?.visible, 20_000);
		const again = (await row())!.windowId;
		await until('its page', () => op<boolean>('webview', 'executeJavaScript', { windowId: again, code: `location.search === '?kept=1'` }));
		expect((await op('window', 'getBounds', { windowId: again })).bounds).toEqual(bounds);
		await op('window', 'close', { windowId: again });
		await Bun.sleep(800);
	}, 150_000);
});
