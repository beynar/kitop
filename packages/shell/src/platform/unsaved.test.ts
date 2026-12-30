import { afterEach, beforeEach, expect, test } from 'bun:test';
import { interrupts } from '../updater/interrupts.ts';
import { deliverPlatformEvent, initPlatformForTests } from './bus.ts';
import { askBeforeQuit, hasUnsavedChanges } from './unsaved.ts';

const ORIGIN = 'http://127.0.0.1:4000';
type Page = { url?: string | null; unsaved?: boolean | 'stuck' | 'gone' | 'fails' | 'reloads'; media?: object | 'stuck' };

/** An app with these pages: what it's asked, and what it answers to a quit. */
function app(pages: { windows: Record<number, Page & { modal?: boolean }>; popovers?: Record<string, Page>; views?: Record<string, Page & { windowId: number }> }, { response = 1, downloads = [] as object[] } = {}) {
	const calls: { op: string; args: any }[] = [];
	const { windows, popovers = {}, views = {} } = pages;
	const at = (a: any): Page => (a.viewId ? views[a.viewId]! : a.popoverId ? popovers[a.popoverId]! : windows[a.windowId]!);
	const ops: Record<string, (a: any) => unknown> = {
		'window.list': () => Object.entries(windows).map(([id, { modal }]) => ({ windowId: Number(id), modal: !!modal })),
		'popover.list': () => Object.keys(popovers).map((id) => ({ id })),
		'view.list': () => Object.entries(views).map(([id, { windowId }]) => ({ id, windowId })),
		'webview.getInfo': (a) => ({ url: at(a).url === undefined ? `${ORIGIN}/` : at(a).url }),
		'webview.getMediaState': (a) => at(a).media === 'stuck' ? 'stuck' : ({ camera: 'none', microphone: 'none', audible: false, ...(at(a).media as object) }),
		'webview.listDownloads': () => downloads,
		'webview.executeJavaScript': (a) => {
			const { unsaved = false } = at(a);
			if (unsaved === 'gone') delete windows[a.windowId];
			if (unsaved === 'reloads') at(a).unsaved = true;
			return unsaved;
		},
		'dialog.showMessageBox': () => ({ response }),
	};
	initPlatformForTests({
		platformCall(request: string) {
			const { service, op, args } = JSON.parse(request);
			calls.push({ op: `${service}.${op}`, args });
			const value = ops[`${service}.${op}`]?.(args) ?? null;
			if (value === 'stuck') return JSON.stringify({ pending: true });
			return JSON.stringify(['gone', 'fails', 'reloads'].includes(value as string) ? { ok: false, error: { code: 'internal', message: 'the page went away' } } : { ok: true, value });
		},
	});
	const of = (op: string) => calls.filter((c) => c.op === op).map((c) => c.args);
	return {
		of,
		async quit(reason: string, guards: string[] = []) {
			await Bun.sleep(1); // it registers once the transport is bound
			const token = of('app.subscribeQuit').at(-1).token;
			const answered = of('app.replyQuit').length;
			deliverPlatformEvent('quitRequested', { requestId: 1, reason, deadline: 0, tokens: [token, ...guards] });
			for (const end = Date.now() + 4000; of('app.replyQuit').length === answered && Date.now() < end; ) await Bun.sleep(1);
			return of('app.replyQuit').at(-1).decision;
		},
	};
}
let off: (() => void) | undefined;
const { location } = globalThis as any; // left there by another file, and this is the app's server
beforeEach(() => {
	delete (globalThis as any).location;
	(globalThis as any)[Symbol.for('kitop.api')] = { origin: ORIGIN };
});
afterEach(() => {
	off?.();
	off = undefined;
	delete (globalThis as any)[Symbol.for('kitop.api')];
	if (location) (globalThis as any).location = location;
});

test('every page of the app is asked: windows, popovers, kept-alive tabs', async () => {
	app({ windows: { 0: {}, 2: {} } });
	expect(await hasUnsavedChanges()).toBe(false);
	app({ windows: { 0: {}, 2: { unsaved: true } } });
	expect(await hasUnsavedChanges()).toBe(true);
	app({ windows: { 0: {} }, popovers: { note: { unsaved: true } } });
	expect(await hasUnsavedChanges()).toBe(true);
	app({ windows: { 0: {} }, views: { 'tab-1': { windowId: 0, unsaved: true } } });
	expect(await hasUnsavedChanges()).toBe(true);
});

test("another site's page isn't asked, nor one without an address", async () => {
	const { of } = app({ windows: { 0: { url: null, unsaved: true } }, views: { web: { windowId: 0, url: 'https://example.com/', unsaved: true } } });
	expect(await hasUnsavedChanges()).toBe(false);
	expect(of('webview.executeJavaScript')).toEqual([]);
});

test('a page that went away has nothing left to lose. One that is stuck may, and so may one that is there and answers with an error', async () => {
	app({ windows: { 0: { unsaved: 'gone' }, 2: {} } });
	expect(await hasUnsavedChanges()).toBe(false);
	const { of } = app({ windows: { 0: { unsaved: 'fails' } } });
	expect(await hasUnsavedChanges()).toBe(true);
	expect(of('webview.executeJavaScript')).toHaveLength(2);
	app({ windows: { 0: { unsaved: 'reloads' } } }); // the document that has replaced it is asked
	expect(await hasUnsavedChanges()).toBe(true);
	app({ windows: { 0: { unsaved: 'stuck' } } });
	expect(await hasUnsavedChanges()).toBe(true);
});

test('quitting with something unsaved: the window comes forward and the user is asked', async () => {
	const { of, quit } = app({ windows: { 0: {}, 2: { unsaved: true } } }, { response: 1 });
	off = askBeforeQuit('Notes');
	expect(await quit('menu')).toBe('cancel');
	expect(of('window.focus')).toEqual([{ windowId: 2 }]);
	expect(of('dialog.showMessageBox')).toEqual([expect.objectContaining({ windowId: 2, message: 'Quit Notes?', buttons: ['Quit', 'Cancel'], cancelId: 1 })]);
});

test("a page that doesn't answer: nobody knows, so the user is asked", async () => {
	const { of, quit } = app({ windows: { 0: { unsaved: 'stuck' } } }, { response: 1 });
	off = askBeforeQuit('Notes');
	expect(await quit('menu')).toBe('cancel');
	expect(of('dialog.showMessageBox')).toHaveLength(1);
});

test('… and the app quits when they say so', async () => {
	const { quit } = app({ windows: { 0: { unsaved: true } } }, { response: 0 });
	off = askBeforeQuit('Notes');
	expect(await quit('menu')).toBe('quit');
});

for (const [name, reason, guards, page] of [
	['everything is saved', 'menu', [], {}],
	['the app has a guard of its own', 'menu', ['its-own'], { unsaved: true }],
	['a signal', 'signal', [], { unsaved: true }],
	['an update in the background, which has looked already', 'update', [], { unsaved: true }],
] as [string, string, string[], Page][])
	test(`no question: ${name}`, async () => {
		const { of, quit } = app({ windows: { 0: page } });
		off = askBeforeQuit('Notes');
		expect(await quit(reason, guards)).toBe('quit');
		expect(of('dialog.showMessageBox')).toEqual([]);
	});

test("Windows' end of session, or an installer: nothing is asked, and Windows isn't told no", async () => {
	const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
	Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
	try {
		const { of, quit } = app({ windows: { 0: { unsaved: true } } }, { response: 1 });
		off = askBeforeQuit('Notes');
		for (const reason of ['logout', 'shutdown', 'system']) expect(await quit(reason)).toBe('quit');
		expect(of('dialog.showMessageBox')).toEqual([]);
		expect(await quit('menu')).toBe('cancel');
		expect(of('app.subscribeQuit')).toEqual([expect.objectContaining({ phase: 'quitRequested', builtIn: true })]);
	} finally {
		Object.defineProperty(process, 'platform', platform);
	}
});

test('what an install in the background waits for', async () => {
	const why = (...args: Parameters<typeof app>) => (app(...args), interrupts());
	expect(await why({ windows: { 0: {} } }, { downloads: [{ state: 'completed' }, { state: 'paused' }] })).toBeNull();
	expect(await why({ windows: { 0: {} } }, { downloads: [{ state: 'downloading' }] })).toContain('downloaded');
	expect(await why({ windows: { 0: {}, 2: { modal: true } } })).toContain('dialog');
	expect(await why({ windows: { 0: { unsaved: true } } })).toContain("isn't saved");
	expect(await why({ windows: { 0: { media: { microphone: 'active' } } } })).toContain('microphone');
	expect(await why({ windows: { 0: { media: 'stuck' } } })).toContain('answer');
	// Another site's tab counts here: a call, a film.
	expect(await why({ windows: { 0: {} }, views: { web: { windowId: 0, url: 'https://example.com/', media: { audible: true } } } })).toContain('sound');
});
