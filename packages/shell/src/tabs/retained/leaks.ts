// What a page does outside of its own elements, in a window it shares with the other tabs' pages: its
// title, its <svelte:head>, what it moves to <body>, its keyboard shortcuts, its modal dialogs, its
// ids. Each goes to the tab it comes from (the component running, or the event being handled), and is
// out of the way while that tab is hidden. Installed once, for good: without a tab, all of it is the
// browser's own.
import { contextTab, type RetainedTab } from './tab.svelte.ts';

type Listener = EventListenerOrEventListenerObject;
/** What a shortcut hears, on the window or the document: for the tab in focus only. */
const KEYS = new Set(['keydown', 'keyup', 'keypress', 'copy', 'cut', 'paste']);

/** The tab something in <head> or <body> was put there by. Null: the window's, whichever tab was first to need it. */
const owners = new WeakMap<Node, RetainedTab | null>();
const owned = new Map<RetainedTab, Set<Element>>();
/** The tab whose code this is: a component's (its setup, its effects), or a handler's of an event in it. */
export const running = (): RetainedTab | undefined => contextTab() ?? tabOf(window.event?.composedPath()[0]);

/** The tab an element is in: in its page, or in what its page moved to <body>. */
export function tabOf(target: EventTarget | null | undefined): RetainedTab | undefined {
	let node = target instanceof Node ? target : null;
	for (; node; node = node.parentNode ?? (node instanceof ShadowRoot ? node.host : null)) {
		const tab = owners.get(node);
		if (tab) return tab;
	}
	return undefined;
}

/** Its page's element. */
export const claim = (panel: Element, tab: RetainedTab) => void owners.set(panel, tab);

function own(node: Node, tab: RetainedTab): void {
	if (tab.closed) return;
	const before = owners.get(node);
	owners.set(node, tab);
	if (!(node instanceof Element)) return;
	// One element the pages take turns with: it goes with the last one that put it there.
	if (before && before !== tab) {
		owned.get(before)?.delete(node);
		put(node, false);
	}
	const all = owned.get(tab) ?? new Set();
	owned.set(tab, all.add(node));
	if (!tab.shown) put(node, true);
}
export const elementsOf = (tab: RetainedTab): Element[] => [...(owned.get(tab) ?? [])].filter((el) => el.isConnected);

/** What its page listens to before the window goes: it may ask to stay, something not being saved. */
const guards = new Map<RetainedTab, Set<Listener>>();
/** Whether its page would keep a browser from leaving it: a `beforeNavigate` that cancels a `leave`, a `beforeunload` it
 *  listens to. Only its own are asked: nothing else leaves. */
export function unsaved(tab: RetainedTab): boolean {
	const held = tab.router!.held();
	const event = document.createEvent('BeforeUnloadEvent') as BeforeUnloadEvent;
	event.initEvent('beforeunload', false, true);
	const page = new EventTarget();
	for (const listener of guards.get(tab) ?? []) page.addEventListener('beforeunload', listener);
	page.dispatchEvent(event);
	return held || event.defaultPrevented || !!event.returnValue;
}
/** What the page before listened to isn't this one's. */
export const newPage = (tab: RetainedTab) => void guards.delete(tab);

let installed = false;
export function installOwnership(): void {
	if (installed) return;
	installed = true;
	const title = Object.getOwnPropertyDescriptor(Document.prototype, 'title')!;
	Object.defineProperty(document, 'title', {
		configurable: true,
		get: () => title.get!.call(document),
		set(text: string) {
			const tab = contextTab();
			if (tab) tab.setTitle(String(text));
			if (!tab || tab.group.focused === tab) title.set!.call(document, text);
		},
	});

	for (const parent of [document.head, document.body]) {
		for (const name of ['appendChild', 'append', 'prepend', 'insertBefore', 'insertAdjacentElement', 'replaceChildren'] as const) {
			const native = parent[name] as (...args: unknown[]) => unknown;
			(parent as unknown as Record<string, unknown>)[name] = function (this: Element, ...args: unknown[]) {
				const tab = this === parent ? running() : undefined;
				// Not what it's put before.
				for (const arg of this !== parent ? [] : name === 'insertBefore' ? args.slice(0, 1) : args) {
					if (!(arg instanceof Node)) continue;
					for (const node of arg instanceof DocumentFragment ? [...arg.childNodes] : [arg]) {
						// A stylesheet code puts in <head> is put once, and every tab's page counts on it: Vite's for a chunk,
						// Svelte's for `css: 'injected'`, a library's. <svelte:head> only puts a text there, its anchor.
						if (parent === document.head && node instanceof Element) owners.set(node, null);
						else if (tab) own(node, tab);
					}
				}
				return native.apply(this, args);
			};
		}
		// What Svelte puts before an anchor of its own (<svelte:head>, a component mounted in <body>), then or later.
		new MutationObserver((records) => {
			for (const { nextSibling, addedNodes } of records) {
				const tab = nextSibling && !(nextSibling instanceof Element) ? owners.get(nextSibling) : undefined;
				// In dev, Vite puts a stylesheet after its last one, maybe before an anchor.
				if (tab) for (const node of addedNodes) if (!owners.has(node) && !(node instanceof Element && node.hasAttribute('data-vite-dev-id'))) own(node, tab);
			}
			for (const all of owned.values()) for (const el of all) if (!el.isConnected) all.delete(el);
		}).observe(parent, { childList: true });
	}

	const wrapped = new WeakMap<object, { target: EventTarget; type: string; capture: boolean; tab: RetainedTab; listener: Listener }[]>();
	const capture = (options: unknown) => (typeof options === 'object' && options ? !!(options as AddEventListenerOptions).capture : !!options);
	for (const target of [window, document, document.documentElement, document.body]) {
		const { addEventListener: add, removeEventListener: remove } = target;
		target.addEventListener = function (this: EventTarget, type: string, listener: Listener | null, options?: unknown) {
			const at = this ?? window;
			const guard = type === 'beforeunload' && at === window;
			const tab = listener && at === target && (guard || KEYS.has(type)) ? running() : undefined;
			if (tab && guard) guards.set(tab, (guards.get(tab) ?? new Set()).add(listener!));
			if (!tab || guard) return add.call(at, type, listener as Listener, options as boolean);
			const all = wrapped.get(listener!) ?? [];
			let entry = all.find((e) => e.target === at && e.type === type && e.capture === capture(options) && e.tab === tab);
			if (!entry) {
				const heard = (event: Event) => {
					if (tab.focused) typeof listener === 'function' ? listener.call(at, event) : listener!.handleEvent(event);
				};
				wrapped.set(listener!, [...all, (entry = { target: at, type, capture: capture(options), tab, listener: heard })]);
			}
			add.call(at, type, entry.listener, options as boolean);
		} as typeof target.addEventListener;
		target.removeEventListener = function (this: EventTarget, type: string, listener: Listener | null, options?: unknown) {
			const at = this ?? window;
			remove.call(at, type, listener as Listener, options as boolean);
			if (type === 'beforeunload' && listener) for (const own of guards.values()) own.delete(listener);
			const all = listener ? wrapped.get(listener) : undefined;
			const found = all?.filter((e) => e.target === at && e.type === type && e.capture === capture(options));
			if (!found?.length) return;
			// One function for several tabs, removed by a component going: the tab that's going.
			const tab = running();
			const entry = found.find((e) => e.tab === tab) ?? found.find((e) => e.tab.closed || !e.tab.ready) ?? found[0]!;
			wrapped.set(listener!, all!.filter((e) => e !== entry));
			remove.call(at, type, entry.listener, options as boolean);
		} as typeof target.removeEventListener;
	}

	// Two panes on one route have the same ids: a label is for the field of its own page.
	EventTarget.prototype.addEventListener.call(window, 'click', (event) => {
		const label = event.target instanceof Element ? event.target.closest('label[for]') : null;
		const tab = label ? tabOf(label) : undefined;
		if (!tab || event.defaultPrevented || !(label instanceof HTMLLabelElement) || !label.control || tabOf(label.control) === tab) return;
		const field = tab.byId(label.htmlFor);
		if (!field) return;
		event.preventDefault();
		field.focus();
		field.click();
	});
}

// --- Hidden, and back ---

type Undo = () => void;
const undos = new WeakMap<RetainedTab, Undo[]>();
const outside = new WeakMap<Element, Undo>();

/** An element of a hidden tab's, in <head> or <body>: no longer in effect, or as it was. */
function put(el: Element, away: boolean): void {
	const undo = outside.get(el);
	if (!away) {
		outside.delete(el);
		return undo?.();
	}
	if (undo) return;
	if (el.parentElement !== document.head) {
		if (!(el instanceof HTMLElement || el instanceof SVGElement)) return;
		const [value, priority] = [el.style.getPropertyValue('display'), el.style.getPropertyPriority('display')];
		el.style.setProperty('display', 'none', 'important');
		outside.set(el, () => (value ? el.style.setProperty('display', value, priority) : el.style.removeProperty('display')));
	} else if (el.matches('style, link[rel~="stylesheet"], meta[name="theme-color"]')) {
		const media = el.getAttribute('media');
		el.setAttribute('media', 'not all');
		outside.set(el, () => (media === null ? el.removeAttribute('media') : el.setAttribute('media', media)));
	}
}

const QUIET = ['beforetoggle', 'toggle', 'close', 'cancel'];
/** A modal dialog makes the rest of the window inert, also when nothing of it shows. Its page doesn't hear it
 *  closed and opened again. */
function quietly(dialog: HTMLDialogElement, fn: () => void): void {
	const hush = (event: Event) => void (event.target === dialog && event.stopImmediatePropagation());
	for (const type of QUIET) EventTarget.prototype.addEventListener.call(window, type, hush, true);
	fn();
	// `close` and `toggle` come in a task of their own.
	setTimeout(() => QUIET.forEach((type) => EventTarget.prototype.removeEventListener.call(window, type, hush, true)), 50);
}

/** It leaves the screen: at once, what reaches the other tabs. */
export function leave(tab: RetainedTab, panel: Element | null): void {
	const elements = elementsOf(tab);
	const back: Undo[] = [];
	undos.set(tab, back);
	for (const root of [panel, ...elements]) {
		if (!root) continue;
		for (const dialog of [root, ...root.querySelectorAll('dialog')]) {
			if (!(dialog instanceof HTMLDialogElement) || !dialog.open || !dialog.matches(':modal')) continue;
			quietly(dialog, () => dialog.close(dialog.returnValue));
			back.push(() => dialog.isConnected && !dialog.open && quietly(dialog, () => dialog.showModal()));
		}
	}
	for (const el of elements) put(el, true);
}

/** Its effects are paused: its ids and its groups no longer answer for those of a page on screen. */
export function settle(tab: RetainedTab, panel: Element | null): void {
	const back = undos.get(tab);
	if (!back) return;
	const take = (el: Element, name: string) => {
		const value = el.getAttribute(name)!;
		el.removeAttribute(name);
		back.unshift(() => void (el.hasAttribute(name) || el.setAttribute(name, value)));
	};
	for (const root of [panel, ...elementsOf(tab).filter((el) => el.parentElement === document.body)]) {
		if (!root) continue;
		if (root !== panel && root.id) take(root, 'id');
		for (const el of root.querySelectorAll('[id]')) take(el, 'id');
		for (const el of root.querySelectorAll<HTMLInputElement>('input[type="radio"][name], details[name]')) if (!el.form) take(el, 'name');
	}
}

/** Back on screen, before its effects run again. */
export function comeBack(tab: RetainedTab): void {
	for (const el of elementsOf(tab)) put(el, false);
	for (const undo of undos.get(tab) ?? []) undo();
	undos.delete(tab);
}
/** Its page is destroyed: what's still there wasn't the page's to remove. It's the window's, as it was. */
export function forget(tab: RetainedTab): void {
	const left = elementsOf(tab);
	comeBack(tab);
	for (const el of left) owners.set(el, null);
	owned.delete(tab);
	if (tab.closed || !tab.ready) guards.delete(tab);
}
