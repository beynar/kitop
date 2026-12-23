// A component's imports of `$app/state`, `$app/navigation` and `$app/forms`, for the tab it's in
// (the Vite plugin writes the calls: kit.ts). Its `goto()` moves its own tab, also after an `await` and
// whichever pane has the focus by then; once its tab is closed, or its page let go, nothing.
import { contextTab, type RetainedTab } from './tab.svelte.ts';

const ROUTED = new Set(['goto', 'preloadData', 'pushState', 'replaceState', 'disableScrollHandling', 'applyAction']);
type Fn = (...args: unknown[]) => unknown;

function bound(tab: RetainedTab, original: unknown, name: string): unknown {
	if (name === 'page') return tab.page;
	if (name === 'navigating') return tab.navigating;
	if (!ROUTED.has(name)) return original; // the others find their tab, or are the window's
	return (...args: unknown[]) => {
		if (tab.gone) return Promise.resolve();
		return tab.router ? tab.router[name](...args) : (original as Fn)(...args);
	};
}

export function bindTab<T>(original: T, name?: string): T {
	const tab = contextTab();
	if (!tab) return original;
	if (name) return bound(tab, original, name) as T;
	return Object.fromEntries(Object.entries(original as object).map(([key, value]) => [key, bound(tab, value, key)])) as T;
}
