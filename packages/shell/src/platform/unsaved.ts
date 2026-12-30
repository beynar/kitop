// What's lost if the app's pages go now. A browser asks a page with something unsaved before leaving it
// (`beforeunload`, SvelteKit's `beforeNavigate`); quitting an app doesn't, on any of the three systems: it's asked here.
import { subscribeQuit, type QuitReason } from './app-lifecycle.ts';
import { callPlatform } from './bus.ts';
import type { WebviewTarget } from './index.ts';

/** A page that hasn't answered by then is stuck. */
const ANSWER_MS = 2000;

interface OpenPage {
	windowId?: number;
	target: WebviewTarget;
}

const appOrigin = () => (typeof location === 'undefined' ? (globalThis as any)[Symbol.for('kitop.api')]?.origin : location.origin) as string | undefined;

/** Every page: the windows', the popovers', and those in a web view of their own (a kept-alive tab, another site). */
export async function openPages(): Promise<OpenPage[]> {
	const [windows, popovers, views] = await Promise.all([
		callPlatform<{ windowId: number }[]>('window', 'list'),
		callPlatform<{ id: string }[]>('popover', 'list').catch(() => []),
		callPlatform<{ id: string; windowId: number }[]>('view', 'list').catch(() => []),
	]);
	return [
		...windows.map(({ windowId }) => ({ windowId, target: { windowId } })),
		...popovers.map(({ id }) => ({ target: { popoverId: id } })),
		...views.map(({ id, windowId }) => ({ windowId, target: { viewId: id } })),
	];
}

// What the browser does before a page goes. It shows no dialog of the page's then: the page that asks by itself hears no.
const ASK = `(() => {
	const { alert, confirm, prompt } = window, scroll = history.scrollRestoration;
	Object.assign(window, { alert() {}, confirm: () => false, prompt: () => null });
	try {
		const event = document.createEvent('BeforeUnloadEvent');
		event.initEvent('beforeunload', false, true);
		dispatchEvent(event);
		return event.defaultPrevented || !!event.returnValue;
	} finally {
		Object.assign(window, { alert, confirm, prompt });
		history.scrollRestoration = scroll;
	}
})()`;

async function asks(page: OpenPage, again = true): Promise<boolean | 'stuck'> {
	try {
		// Another site's isn't the app's to ask.
		const { url } = await callPlatform<{ url: string | null }>('webview', 'getInfo', { ...page.target });
		if (!url || !URL.canParse(url) || new URL(url).origin !== appOrigin()) return false;
		return !!(await callPlatform<boolean>('webview', 'executeJavaScript', { ...page.target, code: ASK }));
	} catch {
		// Gone: nothing of it is left to lose. Another document has replaced it: that one is asked.
		const target = JSON.stringify(page.target);
		if (!(await openPages()).some((open) => JSON.stringify(open.target) === target)) return false;
		return again ? asks(page, false) : 'stuck';
	}
}

/** The pages that would keep a browser from leaving them. `stuck`: it doesn't answer, nobody knows. */
export async function unsavedPages(): Promise<(OpenPage & { stuck: boolean })[]> {
	const asked = await Promise.all(
		(await openPages()).map(async (page) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const late = new Promise<'stuck'>((resolve) => (timer = setTimeout(() => resolve('stuck'), ANSWER_MS)));
			const answer = await Promise.race([asks(page), late]);
			clearTimeout(timer);
			return { ...page, stuck: answer === 'stuck', unsaved: !!answer };
		}),
	);
	return asked.filter((page) => page.unsaved);
}

/** Whether a page of the app has something that isn't saved: it would keep a browser from leaving it, with `beforeunload`
 *  or a `beforeNavigate` that cancels a `leave`. Every window, tab and popover is asked. One that doesn't answer within
 *  two seconds counts as having some. */
export const hasUnsavedChanges = async (): Promise<boolean> => (await unsavedPages()).length > 0;

/** The question a browser asks, before the app quits. An app with a guard of its own (`onQuitRequested`) asks its own. */
export function askBeforeQuit(appName: string): () => void {
	// A signal doesn't wait for an answer, and nobody is there to give one to an update in the background, which has
	// looked by itself. Windows' end of session goes on without one, and so does an installer that closes the app.
	const unasked: QuitReason[] = ['signal', 'update', ...(process.platform === 'win32' ? (['logout', 'shutdown', 'system'] as const) : [])];
	return subscribeQuit('quitRequested', async (request) => {
		const { reason, tokens } = request as typeof request & { tokens: string[] };
		if (tokens.length > 1 || unasked.includes(reason)) return 'quit';
		// One that's stuck is asked about too: nobody knows, and the question doesn't need the page.
		const pages = await unsavedPages();
		const page = pages.find(({ stuck }) => !stuck) ?? pages[0];
		if (!page) return 'quit';
		const { windowId } = page;
		// The window it's about, and the question on it.
		if (windowId !== undefined) await callPlatform('window', 'focus', { windowId }).catch(() => {});
		const { response } = await callPlatform<{ response: number }>('dialog', 'showMessageBox', {
			...(windowId !== undefined && { windowId }),
			type: 'warning', message: `Quit ${appName}?`, detail: 'Changes you made may not be saved.', buttons: ['Quit', 'Cancel'], cancelId: 1, standard: true,
		});
		return response === 0 ? 'quit' : 'cancel';
	}, true);
}
