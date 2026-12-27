import { goto as windowGoto } from '$app/navigation';
import { navigating as windowNavigating, page as windowPage } from '$app/state';
import type { RetainedTabs } from './group.svelte.ts';
import { contextTab, type RetainedTab } from './tab.svelte.ts';

/** A tab, for the code of its page: whether it shows, and what SvelteKit says of it. */
export interface CurrentTab {
	/** Its id in `api.items`; undefined without `retain`. */
	readonly id: string | undefined;
	/** On screen. A hidden page's effects are paused; its timers, its sockets and its window's listeners aren't. */
	readonly shown: boolean;
	/** On screen, in the pane in focus. */
	readonly focused: boolean;
	/** `page` and `navigating` from `$app/state`, of this tab. */
	readonly page: typeof windowPage;
	readonly navigating: typeof windowNavigating;
	/** SvelteKit's `goto()`, for this tab whichever has the focus; nothing once it's closed. */
	goto: typeof windowGoto;
	/** With `retain: { history: 'tab' }`: a page back or forward in this tab, whichever has the focus.
	 *  False: nothing that way. Otherwise, in the window's history. */
	back(): boolean;
	forward(): boolean;
	/** Its page made again at its address: see `reload()` of the tabs. */
	reload(): Promise<boolean>;
	/** Whether it has a page that way. Reactive. Without `history: 'tab'`, nobody knows: true. */
	readonly canGoBack: boolean;
	readonly canGoForward: boolean;
}

const group = () => (globalThis as { __desktopTabs?: RetainedTabs }).__desktopTabs;
const go = (delta: number) => (history.go(delta), true);
const WINDOW: CurrentTab = {
	id: undefined, shown: true, focused: true, page: windowPage, navigating: windowNavigating, goto: (...args) => windowGoto(...args),
	back: () => WINDOW.canGoBack && go(-1),
	forward: () => WINDOW.canGoForward && go(1),
	reload: async () => group()?.reloadFront() ?? (location.reload(), true),
	get canGoBack() { return group()?.perTab ? group()!.canFront(-1) : true; },
	get canGoForward() { return group()?.perTab ? group()!.canFront(1) : true; },
};

const made = new WeakMap<RetainedTab, CurrentTab>();
function handle(tab: RetainedTab): CurrentTab {
	let own = made.get(tab);
	if (!own)
		made.set(
			tab,
			(own = {
				get id() { return tab.id; },
				get shown() { return tab.shown; },
				get focused() { return tab.focused; },
				page: tab.page as unknown as typeof windowPage,
				navigating: tab.navigating as typeof windowNavigating,
				goto: async (...args) => {
					if (tab.closed) return;
					if (!tab.router) await tab.load();
					await tab.router?.goto(...args);
				},
				back: () => (tab.group.perTab ? tab.go(-1) : go(-1)),
				forward: () => (tab.group.perTab ? tab.go(1) : go(1)),
				reload: () => tab.reload(),
				get canGoBack() { return !tab.group.perTab || tab.can(-1); },
				get canGoForward() { return !tab.group.perTab || tab.can(1); },
			}),
		);
	return own;
}

/** The tab a component is in. Called in its setup, like `getContext`. In the layout, or without
 *  `retain`: the window's page, always shown. */
export function useTab(): CurrentTab {
	const tab = contextTab();
	return tab ? handle(tab) : WINDOW;
}

/** The tab a function is called for: the component running, the event being handled, else the tab in
 *  focus. For your modules: call it first, and use what it gives after an `await`. */
export function currentTab(): CurrentTab {
	const tab = group()?.current();
	return tab ? handle(tab) : WINDOW;
}
