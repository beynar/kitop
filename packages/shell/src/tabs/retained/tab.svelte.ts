// A tab whose page stays: its own SvelteKit router (kit.ts), its own `page`, its place in the history.
// Hidden, its page is out of sight and its effects are paused; what it shows and its state stay.
import { getContext, setContext } from 'svelte';
import type { Navigation, NavigationTarget } from '$app/navigation';
import type { Pending } from '../../navigation/pending.svelte.ts';
import type { RetainedTabs } from './group.svelte.ts';
import { claim, elementsOf, newPage, tabOf, unsaved } from './leaks.ts';

/** SvelteKit's tree of components: a layout, the page under it (runtime/props.svelte.js). */
export interface RenderNode {
	component: unknown;
	error?: unknown;
	data: Record<string, unknown>;
	child?: RenderNode;
}
type Uses = { url: boolean; route: boolean; parent: boolean; params: Set<string>; search_params: Set<string>; dependencies: Set<string> };
export interface BranchNode {
	loader: unknown;
	data: Record<string, unknown> | null;
	server: { uses?: Uses } | null;
	universal: { uses?: Uses } | null;
}
type Branch = (BranchNode | undefined)[];
type Route = { id: string; layouts: ([boolean, unknown] | undefined)[]; leaf: [boolean, unknown] };
export interface RouterState {
	branch: Branch;
	error: unknown;
	url: URL;
	params: Record<string, string>;
	route: Route | null;
	nav: unknown;
}
export type Result = { state: RouterState; props: { tree: RenderNode; page: Record<string, unknown> } };
type Props = { tree: RenderNode; form: unknown; error: unknown; components: unknown[]; onerror: (error: unknown, reset: () => void) => void };
type Fn = (...args: any[]) => any;
type Metadata = { historyIndex: number; navigationIndex: number; state: string; persistState: boolean; resetIndex: number; pageUrl?: string };
export type Where = { type: string; url: URL; reset?: boolean; replace_state?: boolean; state?: unknown; persist_state?: boolean; event?: Event; action_result?: unknown };

/** A tab's router: `createRouter` in kit.ts. */
export interface Router {
	current: RouterState;
	readonly metadata: Metadata;
	readonly scroll?: { x: number; y: number };
	goto: Fn;
	_goto: Fn;
	navigate(options: Where): Promise<void>;
	return_to(url: URL): Promise<void>;
	readonly reloading: boolean;
	held(): boolean;
	readonly token: object;
	reload(url: URL, renewed: Promise<unknown>, token: object): Promise<boolean>;
	refresh_later(stale: Stale): Promise<void>;
	adopt(index: number, node: BranchNode): void;
	persist_state(): void;
	stop(): void;
	[name: string]: any;
}
/** The window's router, as kit.ts shows it. */
export interface WindowKit {
	readonly app: { hash: boolean };
	current: RouterState;
	readonly props: Props;
	readonly page: PageLike;
	readonly callbacks: { before: Set<Fn>; on: Set<Fn>; after: Set<Fn> };
	readonly caches: Record<string, unknown>;
	readonly HISTORY_METADATA_KEY: string;
	Props: new (props: object) => Props;
	RenderNode: new (component: unknown, error?: unknown) => RenderNode;
	update_page(page: object): void;
	set_navigation(navigation: Navigation | null): void;
	apply(result: Result): void;
	leave(options: Where): Promise<void>;
	stringify(value: unknown): string;
	parse(text: string): any;
	router(): Promise<{ createRouter(tab: RetainedTab, main: WindowKit): Router }>;
}
export interface PageLike {
	url: URL;
	params: Record<string, string>;
	route: { id: string | null };
	data: Record<string, any>;
	form: any;
	error: any;
	state: Record<string, any>;
	status: number;
	shallow: any;
}
export type Stale = { all: boolean; resources: (string | URL | ((url: URL) => boolean))[] };
type Entry = { key: number; state: Record<string, unknown> | null; url: URL };
/** Its entries as JSON, for a reload of the window. */
export type SavedHistory = { entries: { state: Entry['state']; url: string }[]; at: number };
/** As many as a browser keeps. */
const MAX_ENTRIES = 100;
const replaced = (entries: Entry[], at: number, entry: Entry) => entries.map((e, i) => (i === at ? entry : e));

const KEY = Symbol.for('kitop.tab');
const DEPTH = Symbol.for('kitop.depth');
/** How many layouts are around the component being set up. */
export const layoutDepth = () => getContext<number | undefined>(DEPTH) ?? 0;
export const provideDepth = (depth: number) => void setContext(DEPTH, depth);
/** Unlike those of the entries left by an earlier page (a reload). */
let seq = Date.now();

/** The tab whose component is running (its setup, its template, its effects), and whatever it calls then. Null: one of
 *  the window's layouts. Undefined: none is running. */
export function componentTab(): RetainedTab | null | undefined {
	try {
		return getContext<RetainedTab | undefined>(KEY) ?? null;
	} catch {
		return undefined;
	}
}
export const contextTab = (): RetainedTab | undefined => componentTab() ?? undefined;
export const provideTab = (tab: RetainedTab) => void setContext(KEY, tab);

/** SvelteKit's `page`, one per tab. */
class PageState implements PageLike {
	data = $state.raw<Record<string, any>>({});
	form = $state.raw<any>(null);
	error = $state.raw<any>(null);
	params = $state.raw<Record<string, string>>({});
	route = $state.raw<{ id: string | null }>({ id: null });
	shallow = $state.raw<any>(null);
	state = $state.raw<Record<string, any>>({});
	status = $state.raw(200);
	url = $state.raw(new URL('a:'));
}
const PAGE = ['data', 'form', 'error', 'params', 'route', 'shallow', 'state', 'status', 'url'] as const;
export const pageOf = (page: PageLike) => Object.fromEntries(PAGE.map((key) => [key, page[key]])) as unknown as PageLike;

/** What a tab's page registered, then what the layout did when the tab is the window's. */
class Callbacks extends Set<Fn> {
	#outside: () => Iterable<Fn>;
	constructor(outside: () => Iterable<Fn>) {
		super();
		this.#outside = outside;
	}
	/** The page's alone. */
	run(navigation: unknown) {
		super.forEach((fn) => fn(navigation));
	}
	override *[Symbol.iterator](): SetIterator<Fn> {
		yield* super[Symbol.iterator]();
		yield* this.#outside();
	}
	override forEach(fn: (value: Fn, key: Fn, set: Set<Fn>) => void) {
		for (const callback of this) fn(callback, callback, this);
	}
}

/** The registrations of `snapshot()` in a tab, and SvelteKit's functions over them (client/snapshots.js). */
class Snapshots {
	readonly snapshot_registrations = new Set<{ id: string; capture(): unknown; restore(value: unknown): void; reset?(): void }>();
	readonly navigation_snapshots: Record<number, Record<string, string>> = {};
	get_idle_history_index: () => number | null = () => null;
	/** Whether the page on screen is the current entry's: its router says. */
	here: () => boolean = () => true;
	#kit: WindowKit;
	constructor(kit: WindowKit) {
		this.#kit = kit;
	}
	capture = (index: number) => {
		if (!this.here()) return;
		if (!this.snapshot_registrations.size) return void delete this.navigation_snapshots[index];
		this.navigation_snapshots[index] = Object.fromEntries([...this.snapshot_registrations].map(({ id, capture }) => [id, this.#kit.stringify(capture())]));
	};
	restore = (index: number, reset?: Set<unknown>) => {
		const values = this.navigation_snapshots[index];
		for (const r of this.snapshot_registrations) {
			if (values && Object.hasOwn(values, r.id)) r.restore(this.#kit.parse(values[r.id]!));
			else if (reset?.has(r)) r.reset?.();
		}
	};
}

type Scrolled = { x: number; y: number };
/** Where an element is under another, by position: to find it again once the page was made again. */
const pathTo = (el: Element, root: Element): number[] => {
	const path: number[] = [];
	for (let node: Element | null = el; node && node !== root; node = node.parentElement) path.unshift(Array.prototype.indexOf.call(node.parentElement?.children ?? [], node));
	return path;
};

const put = (el: Element, at: Scrolled) => {
	if (el.scrollLeft !== at.x) el.scrollLeft = at.x;
	if (el.scrollTop !== at.y) el.scrollTop = at.y;
};

export class RetainedTab {
	/** Its tab's id. A restored tab takes the one the window opened with. */
	id = $state('');
	/** On screen. */
	shown = $state(false);
	/** Its effects run: a moment longer than it's shown, for those that follow `shown`. */
	running = $state(true);
	/** It has a page: not before its first navigation is over. */
	ready = $state(false);
	/** How many times that page was made again in place: another number, another page. */
	made = $state(0);
	readonly group: RetainedTabs;
	readonly #state = new PageState();
	#navigation = $state.raw<Navigation | null>(null);
	/** `page` and `navigating`, as its components read them. */
	readonly page: PageLike;
	readonly navigating: Record<string, any>;
	readonly callbacks: { before: Callbacks; on: Callbacks; after: Callbacks };
	readonly snapshots: Snapshots;
	props: Props = $state.raw()!;
	router: Router | null = null;
	/** What its router rendered last. */
	result: RouterState | null = null;
	pending?: Pending;
	/** What `invalidate` asked for while it was hidden. */
	stale: Stale | null = null;
	/** While it runs what it missed, or what another pane just ran: when that was asked. */
	since = 0;
	/** The caches of queries are the window's: one tab refreshes them for all. */
	quiet = false;
	closed = false;
	title: string | undefined;
	entry: Entry;
	/** Where it was and where it is, with `history: 'tab'`: Back and Forward stay in it. */
	#past = $state.raw<{ entries: Entry[]; at: number }>({ entries: [], at: 0 });
	/** It went back while its page was on its way: its router isn't there yet. */
	#behind = false;
	/** A traversal its page can still cancel, and those asked meanwhile: each starts from where the one before ends. */
	#asking: PopStateEvent | null = null;
	#next: number[] = [];
	/** Whether the window's history has its entry: Back can go there. */
	written = false;
	/** SvelteKit's tables of scroll positions and snapshots (sessionStorage, in a window). */
	readonly tables: Record<string, unknown> = {};
	readonly #listeners = new Map<string, Fn[]>();
	#panel: HTMLElement | null = null;
	#autoscroll = true;
	#focus: HTMLElement | null = null;
	/** What scrolls around it (the window, the layout's containers), while it's hidden. */
	readonly #around = new Map<Element, Scrolled>();
	/** Its own containers, once scrolled. */
	readonly #inside = new Map<Element, Scrolled>();
	#lost: { path: number[]; at: Scrolled }[] = [];
	#loading: Promise<void> | null = null;
	/** A reload was asked, and hasn't begun: the user may have to say whether to lose what isn't saved. */
	#asked = false;
	/** What waits for it to be on screen. */
	#waking: (() => void)[] = [];
	/** The remote queries its loads read since a page came, preloads included. */
	readonly loaded = new Set<string>();

	constructor(group: RetainedTabs, id: string, url: URL) {
		this.group = group;
		this.id = id;
		this.entry = { key: ++seq, state: null, url };
		this.#past = { entries: [this.entry], at: 0 };
		const { kit } = group;
		const page = this.#state;
		this.page = Object.defineProperties({}, Object.fromEntries(PAGE.map((key) => [key, { enumerable: true, get: () => page[key] }]))) as PageLike;
		const navigation = (key: string) => ({ enumerable: true, get: () => (this.#navigation as Record<string, any> | null)?.[key] ?? null });
		this.navigating = Object.defineProperties({}, Object.fromEntries(['from', 'to', 'type', 'willUnload', 'delta', 'complete'].map((key) => [key, navigation(key)])));
		this.callbacks = {
			before: new Callbacks(() => group.outside('before', this)),
			on: new Callbacks(() => group.outside('on', this)),
			after: new Callbacks(() => group.outside('after', this)),
		};
		this.snapshots = new Snapshots(kit);
		page.url = url;
		this.#fresh();
	}

	/** In the pane in focus, on screen: the window's address, title and shortcuts are its. */
	get focused(): boolean {
		return this.shown && this.group.focused === this;
	}

	/** On its way to its first page. */
	get entering(): boolean {
		return !this.ready || (this.#navigation?.type as string) === 'enter';
	}

	get navigation(): Navigation | null {
		return this.#navigation;
	}

	/** Its page, under the tabs' layout. */
	get child(): RenderNode | undefined {
		let node: RenderNode | undefined = this.props.tree;
		for (let i = 0; node && i <= this.group.depth; i++) node = node.child;
		return node;
	}

	/** SvelteKit's root renders its page with this, in place of the window's. */
	readonly view = ((tab: RetainedTab) => ({
		get page() { return tab.page; },
		get components() { return tab.props.components; },
		get onerror() { return tab.props.onerror; },
		get form() { return tab.props.form; },
		get error() { return tab.props.error; },
		get pending() { return tab.pending; },
	}))(this);

	/** No page yet, or no longer. */
	#fresh() {
		const { kit } = this.group;
		this.props = new kit.Props({
			page: this.page,
			tree: new kit.RenderNode(kit.props.tree.component),
			form: undefined,
			error: undefined,
			// Its page threw while rendering: the nearest error page takes its place, and `page` says so.
			onerror: (error: any, reset: () => void) => {
				if (error && typeof error === 'object') Object.assign(this.#state, { error, status: error.status ?? 500 });
				this.group.broke(this, reset);
			},
		});
	}

	/** The window's tree, down to the tabs' layout: a node is one router's to write. */
	#layouts(page: boolean): RenderNode {
		const { kit, depth } = this.group;
		const copy = (from: RenderNode, left: number): RenderNode => {
			const node = new kit.RenderNode(from.component, from.error);
			node.data = from.data;
			node.child = from.child && left > 0 ? copy(from.child, left - 1) : page ? from.child : undefined;
			return node;
		};
		return copy(kit.props.tree, depth);
	}

	/** The page the window has already: the tab it opened with, or a navigation of the window's own router. */
	take(went = false): void {
		const { kit } = this.group;
		this.props.tree = this.#layouts(true);
		this.props = Object.assign(new kit.Props({ page: this.page, tree: this.props.tree, form: kit.props.form, error: kit.props.error, onerror: this.props.onerror }), { components: this.props.components });
		Object.assign(this.#state, pageOf(kit.page));
		this.result = kit.current;
		this.#setEntry({ state: history.state, url: new URL(location.href) });
		this.#record(went);
		if (this.router) {
			this.router.stop();
			this.router = null;
			this.connect();
		}
		this.ready = true;
	}

	/** Its router, starting from what the window's has. */
	connect(): void {
		if (this.router || this.closed || !this.group.create) return;
		this.#listeners.clear();
		if (!this.ready) this.props.tree = this.#layouts(false); // SvelteKit takes from it the data that didn't change
		this.router = this.group.create(this);
	}

	/** Where its router starts from: its page, or the window's layouts with no page under them. */
	get start(): { current: RouterState } {
		const from = this.result ?? this.group.kit.current;
		return { current: { ...from, branch: this.ready ? [...from.branch] : from.branch.slice(0, this.group.layout + 1) } };
	}

	/** Loads its page: the first time, or again once its memory was freed. */
	load(): Promise<void> {
		if (this.#loading) return this.#loading;
		const loading: Promise<void> = this.group.connected
			.then(() => {
				if (this.closed || this.ready || this.#loading !== loading) return;
				const back = !!this.entry.state?.[this.group.kit.HISTORY_METADATA_KEY];
				this.connect();
				// Its skeleton reads the layouts' data in `page`, as when SvelteKit goes from a page to another.
				let layout = this.props.tree;
				while (layout.child) layout = layout.child;
				this.#state.data = layout.data;
				const url = new URL(this.entry.url);
				return back ? this.router!.return_to(url) : this.router!.navigate({ type: 'enter', url, replace_state: true });
			})
			.then(() => {
				if (!this.#behind || !this.ready || this.closed) return;
				this.#behind = false;
				this.#traverse();
			})
			.finally(() => {
				if (this.#loading === loading) this.#loading = null;
			});
		return (this.#loading = loading);
	}

	/** Its page is gone, to load again when it's shown: its place in its history and its scroll stay. */
	unload(): void {
		if (this.ready) {
			this.#lost = this.#scrolled();
			this.router?.persist_state();
		}
		this.router?.stop();
		this.router = null;
		this.#loading = null;
		this.result = null;
		this.ready = false;
		this.#left++;
		this.#asking = null;
		this.#next = [];
		this.stale = null;
		this.#navigation = null;
		this.#inside.clear();
		this.#fresh();
		this.#wake();
	}

	/** Its page made again at its address: its loads and what it reads with remote queries run again, and the one on
	 *  screen stays until then. One at a time. False: the user kept it, or it went elsewhere meanwhile. */
	async reload(): Promise<boolean> {
		if (this.closed || this.#asked || this.#asking || this.reloading) return false;
		this.#asked = true;
		let over: Promise<boolean>;
		try {
			await this.group.connected;
			if (!this.ready) {
				// Its first page is on its way, or never came.
				if (this.closed || !this.#loading) return !this.closed;
				this.unload();
				await this.load();
				return this.ready;
			}
			const { key } = this.entry;
			if (unsaved(this) && !(await this.group.mayLose(this))) return false;
			if (this.closed || !this.ready || this.entry.key !== key) return false;
			const token = {};
			const renewed = this.group.renew(this, token);
			if (!this.shown) {
				this.group.letGo(this);
				return true;
			}
			over = this.router!.reload(new URL(this.entry.url), renewed, token);
		} finally {
			this.#asked = false;
		}
		return over;
	}
	get reloading(): boolean {
		return !!this.router?.reloading;
	}
	/** Once it's on screen: what's hidden is paused, and stays as it is. */
	awake(): Promise<void> {
		return new Promise((done) => this.#waking.push(done));
	}
	#wake(): void {
		for (const done of this.#waking.splice(0)) done();
	}
	/** Another page takes the place of the one on screen, at the same entry or not. */
	renew(same: boolean): void {
		this.#left++;
		this.#lost = same ? this.#scrolled() : [];
		this.#inside.clear();
		newPage(this);
		this.made++;
	}

	/** How many times its page was let go. */
	#left = 0;
	/** What its page of now calls, also after an `await`: its router's, the window's before there's one, and nothing
	 *  (`none`) once the tab is closed or that page let go (`max`), whatever page the tab has by then. */
	calls(name: string, original: Fn, { none, own = true }: { none?: unknown; own?: boolean } = {}): Fn {
		const left = this.#left;
		const call = (...args: unknown[]) => (this.closed || left !== this.#left ? none : own && this.router ? this.router[name](...args) : original(...args));
		// A form's answer: the window's router would show it on the page it had, which this tab has taken.
		return (...args) => (!this.group.ready && name.startsWith('apply') ? this.group.connected.then(() => call(...args)) : call(...args));
	}

	close(): void {
		this.closed = true;
		this.#next = [];
		this.router?.stop();
		this.router = null;
		this.#listeners.clear();
		this.#wake();
	}

	/** Runs what SvelteKit listens to in a window: for a tab, only what's its own. */
	dispatch(type: string, event: unknown = {}): unknown[] {
		return (this.#listeners.get(type) ?? []).map((fn) => fn(event));
	}

	/** An entry of its own, back in the window's history: its router goes there. */
	traverse(entry: { key: number; state: Record<string, unknown>; url: URL }): void {
		const from = this.entry;
		this.#setEntry(entry, entry.key);
		this.#before = from;
		this.written = true;
		if (this.router && this.ready) this.dispatch('popstate', new PopStateEvent('popstate', { state: entry.state }));
	}
	/** Where it was before a traversal, if its page cancels it. */
	#before: Entry | null = null;

	// --- Its own history (`history: 'tab'`): the window's has one entry, at the address of the tab in focus ---

	/** The current entry is a new one, or changed. */
	#record(added: boolean): void {
		if (!this.group.perTab) return;
		const { entries, at } = this.#past;
		const next = added ? [...entries.slice(0, at + 1), this.entry].slice(-MAX_ENTRIES) : replaced(entries, at, this.entry);
		this.#past = { entries: next, at: added ? next.length - 1 : at };
	}
	#moveTo(at: number): void {
		const { entries } = this.#past;
		this.#past = { entries, at };
		this.entry = entries[at]!;
		this.group.moved(this);
		this.group.wrote(this, true);
	}
	/** How many pages it went through and can go to. */
	get length(): number {
		return this.#past.entries.length;
	}
	/** Reactive. */
	can(delta: number): boolean {
		return delta !== 0 && !this.closed && !!this.#past.entries[this.#past.at + delta];
	}
	/** `history.go()`, in this tab. False: nothing that way. */
	go(delta: number): boolean {
		if (!delta || this.closed || !this.#past.entries[this.#next.reduce((to, more) => to + more, this.#past.at + delta)]) return false;
		if (this.#asking) this.#next.push(delta);
		// The window just opened: its page is there, not its router.
		else if (this.ready && !this.router) void this.group.connected.then(() => this.go(delta));
		else this.#step(delta);
		return true;
	}
	#step(delta: number): void {
		if (!this.can(delta)) return;
		this.#moveTo(this.#past.at + delta);
		// Its page isn't here (`retain.max`): it comes at this entry once the tab is shown.
		if (this.router && this.ready) this.#traverse();
		else this.#behind = !!this.router;
	}
	#traverse(): void {
		const event = (this.#asking = new PopStateEvent('popstate', { state: this.entry.state }));
		// Once it's over, if nothing said so before: a shallow entry.
		void Promise.all(this.dispatch('popstate', event)).finally(() => this.answered(event));
	}
	/** Its router goes where this traversal asked, or stays: the next one. */
	answered(event: unknown): void {
		if (!event || this.#asking !== event) return;
		queueMicrotask(() => {
			if (this.#asking !== event) return;
			this.#asking = null;
			while (!this.#asking && this.#next.length) this.#step(this.#next.shift()!);
		});
	}
	/** Another navigation began since, whatever traversal was asked or this one: those that waited for it go with it. */
	superseded(event: unknown = this.#asking): void {
		if (this.#asking !== event) return;
		this.#asking = null;
		this.#next = [];
	}
	/** A page it went back to sent it elsewhere: that entry, wherever the tab is by now, is the page it ended at. */
	#redirected(url: URL, moved: Pick<Metadata, 'historyIndex' | 'navigationIndex'>): void {
		const { entries, at } = this.#past;
		const i = entries.findIndex((entry) => (entry.state?.[this.group.kit.HISTORY_METADATA_KEY] as Metadata | undefined)?.historyIndex === moved.historyIndex);
		if (i < 0) return;
		const state = this.#movedTo(entries[i]!, moved);
		if (i === at) this.#write(state, url, true);
		else this.#past = { entries: replaced(entries, i, { ...entries[i]!, state, url: new URL(url) }), at };
	}
	#movedTo({ state }: Entry, moved: Pick<Metadata, 'historyIndex' | 'navigationIndex'>): Record<string, unknown> {
		const key = this.group.kit.HISTORY_METADATA_KEY;
		return { ...state, [key]: { ...(state?.[key] as Metadata | undefined), ...moved, pageUrl: undefined } };
	}
	get history(): SavedHistory {
		const { entries, at } = this.#past;
		return { entries: entries.map(({ state, url }) => ({ state, url: url.href })), at };
	}
	/** The window was reloaded: what it had, around the page it's at. False: it's at another. */
	recall({ entries, at }: SavedHistory): boolean {
		if (entries[at]?.url !== this.entry.url.href) return false;
		const saved = entries.map(({ state, url }) => ({ key: ++seq, state, url: new URL(url) }));
		this.entry = { ...this.entry, state: this.entry.state ?? saved[at]!.state };
		this.#past = { entries: replaced(saved, at, this.entry), at };
		return true;
	}

	#setEntry(entry: { state: Record<string, unknown> | null; url: URL }, key = ++seq): void {
		this.entry = { key, state: entry.state, url: entry.url };
		this.group.moved(this);
	}

	#write(state: Record<string, unknown> | null, url: string | URL | null | undefined, replace: boolean): void {
		const to = url == null || url === '' ? this.entry.url : new URL(url, this.entry.url);
		this.#before = null;
		this.#setEntry({ state, url: new URL(to) }, replace ? this.entry.key : ++seq);
		this.#record(!replace);
		if (!replace) this.#behind = this.written = false;
		this.group.wrote(this, replace);
	}

	readonly container = {
		addEventListener: (type: string, fn: Fn) => this.#listen(type, fn),
		querySelectorAll: (selector: string) => this.#panel?.querySelectorAll(selector) ?? [],
	};
	#listen(type: string, fn: Fn): void {
		this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), fn]);
	}

	byId(id: string): HTMLElement | null {
		const selector = `#${CSS.escape(id)}`;
		for (const root of [this.#panel, ...elementsOf(this)]) {
			const el = root?.matches(selector) ? root : root?.querySelector(selector);
			if (el) return el as HTMLElement;
		}
		return null;
	}
	#fragment(url: URL): HTMLElement | null {
		const id = this.group.kit.app.hash ? (url.hash.split('#', 3)[2] ?? '') : url.hash.slice(1);
		return id ? this.byId(decodeURIComponent(id)) : null;
	}
	contains(node: Node | null): boolean {
		return !!node && tabOf(node) === this;
	}
	get panel(): HTMLElement | null {
		return this.#panel;
	}
	setTitle(title: string): void {
		this.title = title;
		this.group.titled(this);
	}

	/** What the source of SvelteKit's router finds in place of the page's globals and of its modules (kit.ts). */
	get scope() {
		const tab = this;
		const address = () => tab.entry.url;
		const { snapshots } = this;
		return {
			page: this.page,
			update_page: (page: object) => {
				Object.assign(this.#state, page);
				this.group.paged(this, page);
			},
			set_navigation: (navigation: Navigation | null) => {
				this.#navigation = navigation;
				this.group.navigates(this);
			},
			storage: { get: (key: string) => this.tables[key], set: (key: string, value: unknown) => void (this.tables[key] = value) },
			history: {
				scrollRestoration: 'manual',
				get state() { return tab.entry.state; },
				pushState: (state: any, _: string, url?: string | URL) => this.#write(state, url, false),
				replaceState: (state: any, _: string, url?: string | URL) => this.#write(state, url, true),
				// Only to take back a traversal its page cancelled.
				go: (delta: number) => {
					const { entries, at } = this.#past;
					if (this.group.perTab) {
						this.#moveTo(Math.max(0, Math.min(at + delta, entries.length - 1)));
						return this.answered(this.#asking);
					}
					if (this.#before) this.entry = this.#before;
					this.group.takeBack(this);
				},
			},
			location: {
				get href() { return address().href; },
				set href(url: string) { location.href = url; },
				get origin() { return address().origin; },
				get protocol() { return address().protocol; },
				get host() { return address().host; },
				get pathname() { return address().pathname; },
				get search() { return address().search; },
				get hash() { return address().hash; },
				replace: (url: string) => location.replace(url),
				reload: () => location.reload(),
			},
			addEventListener: (type: string, fn: Fn) => this.#listen(type, fn),
			resolve_url: (url: string | URL) => (url instanceof URL ? url : new URL(url, address())),
			scroll_state: (): Scrolled => this.scroll,
			scrollTo: (x: number | ScrollToOptions, y?: number) => this.#scrollTo(typeof x === 'number' ? { x, y: y! } : { x: x.left ?? this.scroll.x, y: x.top ?? this.scroll.y }),
			disable_scroll_handling: () => void (this.#autoscroll = false),
			restore_scroll: (url: URL, reset: boolean, popped?: Scrolled) => {
				if (reset && this.#autoscroll) {
					const element = popped ? null : this.#fragment(url);
					if (element && this.shown) element.scrollIntoView();
					else this.#scrollTo(popped ?? { x: 0, y: 0 });
				}
				this.#autoscroll = true;
				if (this.shown) this.#scrollInside();
			},
			blur_active_element: (reset: boolean) => {
				const el = document.activeElement;
				if (reset && el instanceof HTMLElement && el !== document.body && (this.contains(el) || (this.focused && !this.reloading && !tabOf(el)))) el.blur();
			},
			reset_focus: (url: URL) => {
				if (!this.focused) return;
				const auto = this.#panel?.querySelector<HTMLElement>('[autofocus]');
				if (auto) return auto.focus();
				const el = this.#fragment(url) ?? document.body;
				const tabindex = el.getAttribute('tabindex');
				el.setAttribute('tabindex', '-1');
				el.focus({ preventScroll: true });
				if (tabindex === null) el.removeAttribute('tabindex');
				else el.setAttribute('tabindex', tabindex);
				getSelection()?.removeAllRanges();
			},
			init_transport: () => {},
			set_match_implementation: () => {},
			init_snapshots: (fn: () => number | null) => void (snapshots.get_idle_history_index = fn),
			capture_navigation_snapshot: snapshots.capture,
			current_registrations: () => new Set(snapshots.snapshot_registrations),
			delete_navigation_snapshot: (index: number) => void delete snapshots.navigation_snapshots[index],
			persist_navigation_snapshots: snapshots.capture,
			restore_navigation_snapshot: snapshots.restore,
		};
	}

	/** One of its loads runs. */
	loads<T>(uses: object, load: () => T): T {
		return this.group.loads(this, uses, load);
	}
	/** Asked by its router, after `beforeNavigate`: whether this navigation isn't its own to do. */
	elsewhere(route: Route, options: Where): Promise<boolean> {
		return this.group.elsewhere(this, route, options);
	}
	/** The index of the tabs' layout among a route's. */
	get layout(): number {
		return this.group.layout;
	}
	/** An error page above the tabs' layout would replace it, with the other tabs: it's drawn in this one. */
	within(found: Branch | undefined, branch: Branch, failed: number): Branch | undefined {
		if (!found || failed <= this.layout || found.length > this.layout + 1) return found;
		return [...branch.slice(0, this.layout + 1), found.at(-1)];
	}
	fresh(uses: Uses): boolean {
		return this.since > 0 && this.group.loadedAt(uses) >= this.since;
	}
	/** Nothing at an address that isn't a page of the app's. */
	async missing(url: URL): Promise<boolean> {
		try {
			return (await fetch(url, { method: 'HEAD', headers: { accept: 'text/html' } })).status === 404;
		} catch {
			return true;
		}
	}
	leaves(result: Result): boolean {
		return this.group.leaves(result);
	}
	applied(state: RouterState, moved?: Pick<Metadata, 'historyIndex' | 'navigationIndex'>): void {
		this.ready = true;
		this.result = state;
		if (moved && this.group.perTab) this.#redirected(state.url, moved);
		else if (moved && this.reloading) this.#write(this.#movedTo(this.entry, moved), state.url, true);
		this.group.applied(this);
	}

	/** Its page's and its layouts' data put together again, one of them having changed. */
	compose(branch: Branch): void {
		let data: Record<string, unknown> = {};
		let node: RenderNode | undefined = this.props.tree;
		for (const loaded of branch) {
			if (!loaded || !node) continue;
			data = node.data = { ...data, ...loaded.data };
			node = node.child;
		}
		this.#state.data = data;
	}

	/** Where the window's page is scrolled for it, or was when it left. */
	get scroll(): Scrolled {
		const el = this.#scroller;
		if (this.shown) return { x: el.scrollLeft, y: el.scrollTop };
		return this.#around.get(el) ?? this.#inside.get(el) ?? { x: 0, y: 0 };
	}
	#scrollTo(at: Scrolled): void {
		const el = this.#scroller;
		if (this.shown) el.scrollTo({ left: at.x, top: at.y, behavior: 'instant' });
		else (el === this.#panel ? this.#inside : this.#around).set(el, at);
	}
	/** What scrolls its page: the window, or its own element in a pane. */
	get #scroller(): Element {
		return this.#panel?.hasAttribute('data-sd-pane-page') ? this.#panel : document.scrollingElement!;
	}

	/** Its element, once drawn. */
	mount = (panel: HTMLElement) => {
		this.#panel = panel;
		claim(panel, this);
		// Browsers don't all keep where an element was scrolled once it's no longer drawn.
		const scrolled = (e: Event) => {
			if (e.target instanceof Element && this.shown) this.#inside.set(e.target, { x: e.target.scrollLeft, y: e.target.scrollTop });
		};
		panel.addEventListener('scroll', scrolled, { capture: true, passive: true });
		return () => {
			panel.removeEventListener('scroll', scrolled, { capture: true });
			if (this.#panel === panel) this.#panel = null;
		};
	};

	/** About to leave the screen. */
	remember(): void {
		const active = document.activeElement;
		this.#focus = active instanceof HTMLElement && this.contains(active) ? active : null;
		this.#around.clear();
		for (let el = this.#panel?.parentElement; el; el = el.parentElement) if (el.scrollTop || el.scrollLeft) this.#around.set(el, { x: el.scrollLeft, y: el.scrollTop });
	}

	/** Back on screen, drawn. */
	restore(): void {
		for (let el = this.#panel?.parentElement; el; el = el.parentElement) put(el, this.#around.get(el) ?? { x: 0, y: 0 });
		this.#scrollInside();
		for (const [el, at] of this.#inside) {
			if (this.contains(el)) put(el, at);
			else this.#inside.delete(el);
		}
		this.#wake();
	}
	/** Where its own containers are scrolled, to find them in the page made again. */
	#scrolled(): { path: number[]; at: Scrolled }[] {
		const panel = this.#panel;
		return panel ? [...this.#inside].filter(([el, at]) => panel.contains(el) && (at.x || at.y)).map(([el, at]) => ({ path: pathTo(el, panel), at })) : [];
	}
	/** Those of its page before, once this one is there. */
	#scrollInside(): void {
		if (!this.ready) return;
		for (const { path, at } of this.#lost) {
			const el = path.reduce<Element | undefined>((node, i) => node?.children[i], this.#panel ?? undefined);
			if (!el) continue;
			this.#inside.set(el, at);
			put(el, at);
		}
		this.#lost = [];
	}

	/** The keyboard where it was in its page, once the press on its tab is over. */
	refocus(): void {
		const el = this.#focus;
		this.#focus = null;
		if (!el) return;
		requestAnimationFrame(() => {
			const at = document.activeElement;
			const free = !at || at === document.body || (!!at.closest('[data-sd-tabbar]') && this.group.keyboard);
			if (this.focused && el.isConnected && free) el.focus({ preventScroll: true });
		});
	}
}

/** SvelteKit's navigation target for a tab's address. */
export const targetOf = (page: PageLike): NavigationTarget => ({ url: page.url, params: page.params, route: page.route, scroll: null }) as unknown as NavigationTarget;
