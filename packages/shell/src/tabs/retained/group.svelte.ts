// The tabs that keep their page (<WindowTabs retain>): which are on screen, which one the window follows.
// The window has one address, one history, one title and one layout: those of the tab in focus. SvelteKit's
// own router keeps the window's state and does nothing more: whatever is asked of it goes to a tab's.
import { tick } from 'svelte';
import type { AfterNavigate, Navigation } from '$app/navigation';
import { samePage, type ViewSkeletons } from '../../navigation/pending.svelte.ts';
import type { TabLike } from '../tabs.svelte.ts';
import { comeBack, forget, installOwnership, leave, running, settle, tabOf } from './leaks.ts';
import { RetainedTab, componentTab, contextTab, layoutDepth, pageOf, targetOf, type BranchNode, type RenderNode, type Result, type Router, type RouterState, type SavedHistory, type Stale, type Where, type WindowKit } from './tab.svelte.ts';

/** What it needs of the tab group (tabs.svelte.ts). */
export interface TabsHost {
	readonly activeId: string | null;
	/** The keyboard is in a bar, by choice. */
	readonly pageKeyboard: boolean;
	get(id: string): TabLike | undefined;
	isIsolated(tab: TabLike): boolean;
	keepsAlive(path: string): boolean;
	/** The tabs on screen: one, or one per pane. */
	onScreen(): string[];
	activate(id: string): void;
	open(path: string): TabLike;
	update(id: string, patch: Partial<TabLike>): void;
	/** A tab has a page to show. */
	loaded(): void;
	/** The window's address was changed. */
	addressed(): void;
	/** A tab's page has a `<title>`. */
	titled(id: string, title: string): void;
	/** Something isn't saved in a tab's page: whether the user lets it reload. */
	mayLose(id: string): Promise<boolean>;
	/** Back or forward in the active tab, one with a view of its own; whether it can. */
	traverse(delta: number): void;
	canTraverse(delta: number): boolean;
	/** The active tab, whatever it is. */
	reload(): Promise<boolean>;
}
type Fn = (...args: any[]) => any;
/** What SvelteKit keeps for a remote query, for every page that reads it (runtime/client/remote-functions). */
type Query = PromiseLike<unknown> & Record<(typeof WRITES)[number], (value?: unknown) => unknown>;
type LiveQuery = { reconnect(): Promise<void> };
/** A tab's reload, by its navigation: over once another one begins there. */
type Asker = { tab: RetainedTab; token: object };
/** `kitop` (kit.ts): `make` makes another like it. Who reads it: in how many places of a tab's page; a layout; code that
 *  doesn't say whose it is (`loose`: a load once it has waited, a module, what ran before there were tabs). `asker`: the
 *  reload a live query was connected again for. */
type QueryEntry<R = Query> = { resource: R; kitop: { make: () => R; pages: WeakMap<RetainedTab, number>; layout: boolean; loose: boolean; asker?: Asker } };
type Queries<R> = Map<string, Map<string, QueryEntry<R>>>;
/** A query, whatever its entry: SvelteKit makes another one when it's read again after a while. */
const keyOf = (id: string, payload: string) => `${id}/${payload}`;
/** A reload doesn't wait longer for the queries (ms): a slow one arrives in the new page. */
const QUERIES_WAIT = 3000;
type Kind = 'before' | 'on' | 'after';
/** In the entries of the window's history: whose they are, and where they are in it. */
type Mark = { tab: string; key: number; at: number };
type Globals = { __desktopKit?: WindowKit; __desktopTabs?: RetainedTabs };
/** For a reload of the window, by tab (sessionStorage), with `history: 'tab'`. */
const SAVED = 'kitop:tab-history';
type Saved = { owner?: string; active: string | null; tabs: (readonly [string, SavedHistory])[] };

/** On the server, the page of the only tab it knows: drawn the same, for the browser to take over. */
export type ServerTab = { id: string; shown: boolean; running: boolean; ready: boolean };
export const SERVER_TAB: ServerTab = { id: '', shown: true, running: true, ready: true };

const page = typeof window !== 'undefined' && typeof document !== 'undefined';
/** `retain` works here: this SvelteKit is one kit.ts knows (the Vite plugin says so), and it's the desktop app. */
export const canRetain = (): boolean => !!(import.meta as { env?: { KITOP_RETAIN?: boolean } }).env?.KITOP_RETAIN && (!page || !!(globalThis as Globals).__desktopKit);

const pathOf = (url: URL) => url.pathname + url.search + url.hash;
/** Its result depends on the address it was loaded for: it isn't another tab's. */
const bound = (node: BranchNode): boolean => [node.server?.uses, node.universal?.uses].some((uses) => uses && (uses.url || uses.route || uses.params.size > 0 || uses.search_params.size > 0));

const WRITES = ['set', 'fail', 'refresh'] as const;
const written = new WeakMap<Query, number>();
/** Counts what writes a query, whoever does: an answer asked for before that is an old one. */
function count(query: Query): number {
	const n = (written.get(query) ?? 0) + 1;
	if (n === 1) {
		for (const name of WRITES) {
			const own = query[name];
			query[name] = (value) => {
				written.set(query, written.get(query)! + 1);
				return own.call(query, value);
			};
		}
	}
	written.set(query, n);
	return n;
}

export class RetainedTabs {
	readonly kit: WindowKit;
	/** Those with a page, drawn or on its way. */
	pages = $state.raw<RetainedTab[]>([]);
	/** The one the window follows: null while another site's tab, or a kept-alive one, is in front. */
	focused = $state.raw<RetainedTab | null>(null);
	/** How many layouts are above the tabs' own, in SvelteKit's tree; and its place among a route's layouts. */
	readonly depth: number;
	readonly layout: number;
	create: ((tab: RetainedTab) => Router) | null = null;
	readonly connected: Promise<void>;
	/** The tabs have their routers: until then the window's own does what's asked. */
	get ready(): boolean {
		return !!this.create;
	}
	/** Each tab goes back and forward in its own pages (`history: 'tab'`). */
	readonly perTab: boolean;
	/** Whose tabs they are (`restore: { key }`): another's histories aren't theirs. */
	readonly #owner: string | undefined;
	/** From before the window was reloaded, for the tabs that haven't been shown since. */
	#saved = $state.raw(new Map<string, SavedHistory>());
	readonly #host: TabsHost;
	readonly #max: () => number;
	readonly #skeletons: ViewSkeletons | undefined;
	readonly #tabs = new Map<string, RetainedTab>();
	/** The last one in focus: the window's layout has its data still. */
	#last: RetainedTab | null = null;
	/** Least recently shown first. */
	#recent: RetainedTab[] = [];
	#layouts: (BranchNode | undefined)[] = [];
	readonly #stamps = new WeakMap<object, number>();
	/** The queries read by the load that runs, until it waits for something; and by each that ran, by its `uses`. */
	#load: Set<string> | null = null;
	readonly #byLoad = new WeakMap<object, Set<string>>();
	readonly #forward: Record<Kind, Fn>;
	#disposed = false;

	/** `first`: the tab of the page the window opened with; null when that's a tab with a view of its own. */
	constructor(host: TabsHost, first: string | null, options: { max: () => number; perTab?: boolean; owner?: string; skeletons?: ViewSkeletons }) {
		this.#host = host;
		this.perTab = !!options.perTab;
		this.#owner = options.owner;
		this.#max = options.max;
		this.#skeletons = options.skeletons;
		const kit = (this.kit = (globalThis as Globals).__desktopKit!);
		(globalThis as Globals).__desktopTabs = this;
		this.depth = layoutDepth();
		let n = -1;
		this.layout = kit.current.branch.findIndex((node) => node && ++n === this.depth);
		this.#stamp(kit.current.branch);
		this.#layouts = kit.current.branch.slice(0, this.layout + 1);
		this.#at = (history.state as { desktopTab?: Mark } | null)?.desktopTab?.at ?? history.length - 1;
		installOwnership();
		const before = this.perTab ? this.#ownHistories() : undefined;
		if (first) {
			const tab = (this.focused = this.#last = this.#make(first, new URL(location.href)));
			tab.take();
			if (before) this.#recall(tab, before);
			tab.shown = tab.written = true;
			tab.title = document.title || undefined; // the server's
			this.pages = [tab];
			this.#recent = [tab];
			this.#mark(tab);
		}
		// A navigation of the window's own router: before the tabs have theirs, or back from a page without them.
		const forward = (kind: Kind) => (navigation: Navigation | AfterNavigate) => {
			const tab = this.focused;
			if (!tab) return;
			if (kind === 'after' && navigation.type !== 'enter' && !host.keepsAlive(pathOf(new URL(location.href)))) {
				tab.take(navigation.type !== 'popstate' && location.href !== tab.entry.url.href);
				this.#mark(tab);
			}
			return tab.callbacks[kind].run(navigation);
		};
		this.#forward = { before: forward('before'), on: forward('on'), after: forward('after') };
		for (const kind of ['before', 'on', 'after'] as const) kit.callbacks[kind].add(this.#forward[kind]);
		addEventListener('beforeunload', this.#unloading);
		this.connected = kit.router().then(({ createRouter }) => {
			if (this.#disposed) return;
			this.create = (tab) => createRouter(tab, kit);
			for (const tab of this.#tabs.values()) if (tab.ready) tab.connect();
		});
	}

	#make(id: string, url: URL): RetainedTab {
		const tab = new RetainedTab(this, id, url);
		tab.pending = this.#skeletons?.create(`retained-${id}`);
		if (tab.pending) tab.callbacks.on.add(() => tab.pending!.finish());
		this.#tabs.set(id, tab);
		this.#recall(tab, id);
		return tab;
	}

	/** What it was before a reload, under this id. */
	#recall(tab: RetainedTab, id: string): void {
		const saved = this.#saved.get(id);
		if (saved && tab.recall(saved)) this.#saved = new Map([...this.#saved].filter(([other]) => other !== id));
	}

	/** `history` is the tab's whose code asks, else the one in focus's. Installed once: without tabs, it's the window's.
	 *  The tab that was in front, if the window was reloaded. */
	#ownHistories(): string | undefined {
		let front: string | undefined;
		try {
			const saved = JSON.parse(sessionStorage.getItem(SAVED) ?? 'null') as Saved | null;
			sessionStorage.removeItem(SAVED);
			if (saved && saved.owner === this.#owner) {
				front = saved.active ?? undefined;
				this.#saved = new Map(saved.tabs);
			}
		} catch {}
		addEventListener('pagehide', this.#save);
		if (Object.hasOwn(history, 'go')) return front;
		const tabs = () => {
			const group = (globalThis as Globals).__desktopTabs;
			return group?.perTab ? group : undefined;
		};
		const { go } = History.prototype;
		const length = Object.getOwnPropertyDescriptor(History.prototype, 'length')!.get!;
		const move = (delta = 0) => {
			const group = delta ? tabs() : undefined;
			if (group) group.move(delta);
			else go.call(history, delta);
		};
		Object.defineProperties(history, {
			go: { configurable: true, writable: true, value: move },
			back: { configurable: true, writable: true, value: () => move(-1) },
			forward: { configurable: true, writable: true, value: () => move(1) },
			length: { configurable: true, get: () => tabs()?.current()?.length ?? length.call(history) },
		});
		return front;
	}
	readonly #save = () => {
		const tabs = [...[...this.#saved].filter(([id]) => this.#host.get(id)), ...[...this.#tabs].map(([id, tab]) => [id, tab.history] as const)];
		try {
			sessionStorage.setItem(SAVED, JSON.stringify({ owner: this.#owner, active: this.#host.activeId, tabs } satisfies Saved));
		} catch {} // a state that isn't JSON, no room: the tabs start again where they are
	};

	/** `history.go()`, for the tab whose code asks. */
	move(delta: number): void {
		const tab = this.current();
		if (tab) tab.go(delta);
		else this.#host.traverse(delta);
	}

	/** Whether a tab has a page that way. Reactive, for a tab not shown yet too. */
	can(id: string, delta: number): boolean {
		void this.pages;
		const saved = this.#saved.get(id); // read in any case: it goes once the tab is made
		const tab = this.#tabs.get(id);
		return tab ? tab.can(delta) : !!saved?.entries[saved.at + delta];
	}
	/** One page or more that way, in a tab not shown yet too. */
	go(id: string, delta: number): boolean {
		return (this.#tabs.get(id) ?? this.#make(id, new URL(this.#host.get(id)?.path ?? '/', location.href))).go(delta);
	}

	/** The same for the tab in front. */
	canFront(delta: number): boolean {
		return this.#host.canTraverse(delta);
	}

	get(id: string): RetainedTab | undefined {
		return this.#tabs.get(id);
	}

	/** The first tab is one that was saved. */
	rename(from: string, to: string): void {
		const tab = this.#tabs.get(from);
		if (!tab) return;
		this.#tabs.delete(from);
		tab.id = to;
		this.#tabs.set(to, tab);
		this.#recall(tab, to);
		this.#renamed.set(from, to);
		this.#marks = this.#marks.map((id) => (id === from ? to : id));
		if (tab === this.focused) this.#mark(tab); // else the address is another's by now
	}

	/** A tab is wanted on screen: whether it has a page to show now. */
	want(tab: TabLike): boolean {
		const kept = this.#tabs.get(tab.id) ?? this.#make(tab.id, new URL(tab.path ?? '/', location.href));
		if (!this.pages.includes(kept)) this.pages = [...this.pages, kept];
		if (kept.ready) return true;
		if (!kept.router) void kept.load();
		return false;
	}

	/** Its page's skeleton is up, or it's here: what its place can show. */
	drawn(id: string): boolean {
		const tab = this.#tabs.get(id);
		return !!tab && (tab.ready || !!tab.pending?.visible);
	}

	close(id: string): void {
		const tab = this.#tabs.get(id);
		if (!tab) return;
		this.#tabs.delete(id);
		tab.close();
		void tick().then(() => forget(tab)); // once Svelte has destroyed its page
		this.#skeletons?.delete(`retained-${id}`);
		this.pages = this.pages.filter((t) => t !== tab);
		this.#recent = this.#recent.filter((t) => t !== tab);
		if (this.focused === tab) this.focused = null;
	}

	dispose(): void {
		this.#disposed = true;
		for (const kind of ['before', 'on', 'after'] as const) this.kit.callbacks[kind].delete(this.#forward[kind]);
		removeEventListener('beforeunload', this.#unloading);
		removeEventListener('pagehide', this.#save);
		for (const id of [...this.#tabs.keys()]) this.close(id);
		clearTimeout(this.#retry);
		if ((globalThis as Globals).__desktopTabs === this) delete (globalThis as Globals).__desktopTabs;
	}

	// --- On screen ---

	/** What's on screen changed: a tab activated, a pane split or closed, the focus in another. */
	sync(): void {
		const visible = new Set(this.#host.onScreen());
		for (const id of this.#tabs.keys()) if (!visible.has(id) && !this.#host.get(id)) this.close(id);
		const leaving = [...this.#tabs.values()].filter((tab) => tab.shown && !visible.has(tab.id));
		for (const tab of leaving) tab.remember();
		for (const tab of leaving) {
			tab.shown = false;
			leave(tab, tab.panel);
			// Its effects see `shown` change before they're paused.
			void tick().then(() => {
				if (tab.shown || tab.closed) return;
				tab.running = false;
				settle(tab, tab.panel);
			});
		}
		for (const tab of this.#tabs.values()) {
			if (!visible.has(tab.id)) continue;
			this.#recent = [...this.#recent.filter((t) => t !== tab), tab];
			if (tab.shown) continue;
			comeBack(tab);
			tab.running = true;
			tab.shown = true;
			if (tab.stale && tab.router) void this.#catchUp(tab);
		}
		const active = this.#tabs.get(this.#host.activeId ?? '');
		if (active?.shown && active.ready) this.#follow(active);
		else if (!active && this.#host.activeId && visible.has(this.#host.activeId)) this.focused = null;
		this.#limit();
	}

	/** The window follows this tab: its address, its `page`, its layouts' data. No load, nothing rendered again. */
	#follow(tab: RetainedTab): void {
		if (tab === this.focused) return;
		const from = targetOf(pageOf(this.kit.page));
		this.focused = this.#last = tab;
		this.#mirror(tab);
		this.kit.update_page(pageOf(tab.page));
		this.kit.set_navigation(tab.navigation);
		this.#enter(tab);
		if (tab.title !== undefined) document.title = tab.title;
		// For the layout, that's somewhere else (`afterNavigate`); for the pages, nothing happened.
		const delta = this.#delta;
		this.#delta = undefined;
		const navigation = { from, to: targetOf(pageOf(tab.page)), type: delta === undefined ? 'goto' : 'popstate', ...(delta !== undefined && { delta }), willUnload: false, shallow: false, complete: Promise.resolve() };
		void tick().then(() => {
			if (this.focused !== tab) return;
			for (const fn of this.outside('after', tab, true)) fn(navigation);
		});
	}

	/** What the layout registered with SvelteKit: it hears the tab in focus, not one arriving (see #follow). */
	outside(kind: Kind, tab: RetainedTab, arrived = false): Fn[] {
		if (tab !== this.focused || (!arrived && tab.entering)) return [];
		return [...this.kit.callbacks[kind]].filter((fn) => fn !== this.#forward[kind]);
	}

	#mirror(tab: RetainedTab): void {
		const { kit } = this;
		const state = tab.result;
		let to: RenderNode | undefined = kit.props.tree;
		let from: RenderNode | undefined = tab.props.tree;
		for (let i = 0; to && from; i++) {
			to.data = from.data;
			if (i === this.depth) {
				if (from.child) to.child = from.child; // not rendered there: for when the tabs are gone
				break;
			}
			to = to.child;
			from = from.child;
		}
		kit.props.form = tab.props.form;
		kit.props.error = tab.props.error;
		if (state) kit.current = { ...state, nav: { url: state.url, params: state.params, route: { id: state.route?.id ?? null } } };
	}

	/** Beyond `max`: the least recently shown page is let go, never one on screen. */
	#limit(): void {
		const kept = this.#recent.filter((tab) => tab.ready);
		let over = kept.length - this.#max();
		for (const tab of kept) {
			if (over <= 0) break;
			if (tab.shown || tab.id === this.#host.activeId) continue;
			this.letGo(tab);
			over--;
		}
	}
	/** Its page goes, and loads again when the tab is shown. */
	letGo(tab: RetainedTab): void {
		tab.unload();
		this.pages = this.pages.filter((t) => t !== tab);
		void tick().then(() => forget(tab));
	}

	// --- A page made again (`reload`) ---

	/** False: it stays as it was. One that has no page now loads it when it's shown. */
	async reload(id: string): Promise<boolean> {
		return (await this.#tabs.get(id)?.reload()) ?? true;
	}

	reloadFront(): Promise<boolean> {
		return this.#host.reload();
	}

	/** Something isn't saved in its page: on screen, the user says. */
	mayLose(tab: RetainedTab): Promise<boolean> {
		if (!tab.shown) this.#host.activate(tab.id);
		return this.#host.mayLose(tab.id);
	}

	/** SvelteKit made or found a remote query (kit.ts), for the code that runs. */
	reads({ kitop }: QueryEntry<unknown>, id: string, payload: string): void {
		if (this.#load) return void this.#load.add(keyOf(id, payload));
		const tab = componentTab();
		if (!tab) return void (kitop[tab === null ? 'layout' : 'loose'] = true);
		const { pages } = kitop;
		try {
			// As long as what reads it is there: SvelteKit does so for a query that's awaited.
			$effect.pre(() => {
				pages.set(tab, (pages.get(tab) ?? 0) + 1);
				return () => pages.set(tab, pages.get(tab)! - 1);
			});
		} catch {
			kitop.loose = true;
		}
	}
	loads<T>(tab: RetainedTab, uses: object, load: () => T): T {
		const before = this.#load;
		const keys = (this.#load = new Set());
		this.#byLoad.set(uses, keys);
		try {
			return load();
		} finally {
			this.#load = before;
			for (const key of keys) tab.loaded.add(key);
		}
	}
	/** What the loads of these nodes read. */
	#loaded(nodes: RouterState['branch']): string[] {
		return nodes.flatMap((node) => {
			const uses = node?.universal?.uses;
			return uses ? [...(this.#byLoad.get(uses) ?? [])] : [];
		});
	}

	/** The remote queries a tab's page or its loads read, and those that code which doesn't say read. `own`: its failure is
	 *  that page's to show, and nobody else's. */
	*#read<R>(cache: unknown, tab: RetainedTab) {
		const { branch } = tab.result!;
		// An error may come from the layouts, and from a load that isn't in the branch then: all of them run again.
		const loaded = new Set(tab.page.error ? [...tab.loaded, ...this.#loaded(branch)] : this.#loaded(branch.slice(this.layout + 1)));
		for (const [id, entries] of cache as Queries<R>) {
			for (const [payload, entry] of entries) {
				const { pages, layout, loose } = entry.kitop;
				const own = !!pages.get(tab) || loaded.has(keyOf(id, payload));
				if (own || loose) yield { entry, own: own || !(layout || [...this.#tabs.values()].some((other) => pages.get(other))) };
			}
		}
	}

	/** The reload a query is asked again for, while it's asked (kit.ts). */
	asker: Asker | undefined;
	/** Another query like it asks the server. SvelteKit gives the answer to the one the pages read, or it's done here. */
	async #again({ resource: query, kitop }: QueryEntry, own: boolean, asker: Asker): Promise<void> {
		const asked = count(query);
		let answer!: Promise<unknown>;
		const stop = $effect.root(() => {
			this.asker = asker;
			try {
				answer = Promise.resolve(kitop.make());
			} finally {
				this.asker = undefined;
			}
		});
		try {
			const value = await answer;
			if (value !== undefined && written.get(query) === asked) query.set(value);
		} catch (error) {
			if (own && written.get(query) === asked) query.fail(error);
		} finally {
			stop();
		}
	}
	/** Reads again what a tab's page reads with remote queries. Those who show a query keep the value it has until the
	 *  next one is there: no `loading`, no placeholder. Over once they all are, or it takes too long. */
	renew(tab: RetainedTab, token: object): Promise<unknown> {
		const { query_map, live_query_map } = this.kit.caches;
		const asker = { tab, token };
		const all: Promise<unknown>[] = [];
		for (const { entry, own } of this.#read<Query>(query_map, tab)) all.push(this.#again(entry, own, asker));
		for (const { entry } of this.#read<LiveQuery>(live_query_map, tab)) {
			entry.kitop.asker = asker;
			all.push(entry.resource.reconnect());
		}
		return Promise.race([Promise.allSettled(all), new Promise((done) => setTimeout(done, QUERIES_WAIT))]);
	}

	/** Queries of one function are answered with a redirect. Asked again for a reload: it's for that tab, unless it went
	 *  elsewhere since. Otherwise for the tab that reads the query, and nobody's once none does. Undefined: SvelteKit's own,
	 *  for the tab in focus. */
	redirects(id: string, asked: [payload: string, asker?: Asker][]): ((url: string) => Promise<void>) | undefined {
		if (!this.create) return;
		const { query_map, live_query_map } = this.kit.caches as Record<string, Queries<unknown>>;
		const entries = query_map!.get(id) ?? live_query_map!.get(id);
		const current = ({ tab, token }: Asker) => !tab.closed && tab.router?.token === token;
		const to = new Set<RetainedTab>();
		let unsaid = false;
		for (const [payload, asker] of asked) {
			const kitop = entries?.get(payload)?.kitop;
			const reload = asker ?? (kitop?.asker && current(kitop.asker) ? kitop.asker : undefined);
			if (reload) {
				if (current(reload)) to.add(reload.tab);
				continue;
			}
			const reads = (tab: RetainedTab) => !!kitop?.pages.get(tab) || tab.loaded.has(keyOf(id, payload));
			const tab = this.focused && reads(this.focused) ? this.focused : [...this.#tabs.values()].find(reads);
			if (tab) to.add(tab);
			else unsaid ||= !!kitop && (kitop.layout || kitop.loose);
		}
		if (!to.size && unsaid) return;
		return async (url) => void (await Promise.all([...to].map((tab) => tab.router?._goto(url))));
	}

	// --- Asked by a tab's router ---

	/** The state its components read, and the window's when it's the one it follows. */
	paged(tab: RetainedTab, change: object): void {
		if (tab === this.focused) this.kit.update_page(change);
	}

	titled(tab: RetainedTab): void {
		this.#host.titled(tab.id, tab.title!);
	}

	/** The keyboard may go where it was in its page. */
	get keyboard(): boolean {
		return !this.#host.pageKeyboard;
	}

	navigates(tab: RetainedTab): void {
		if (tab === this.focused || tab.id === this.#host.activeId) this.kit.set_navigation(tab.navigation);
		if (!tab.pending) return;
		const { from, to } = tab.navigation ?? {};
		if (!to?.route.id || tab.navigation!.willUnload || !to.params) return tab.pending.cancel();
		if (tab.reloading || (tab.ready && !tab.page.error && samePage(from, to))) return tab.pending.cancel();
		// Started again before it came: its skeleton is up already.
		if (!tab.ready && tab.pending.visible && samePage(tab.pending.visible.props, to)) return;
		tab.pending.start({ route: { id: to.route.id }, params: to.params, url: to.url } as never);
	}

	applied(tab: RetainedTab): void {
		if (tab.closed) return;
		const state = tab.result!;
		this.#stamp(state.branch);
		if (!tab.page.error) {
			tab.loaded.clear();
			for (const key of this.#loaded(state.branch.slice(this.layout + 1))) tab.loaded.add(key);
		}
		for (let i = 0; i <= this.layout; i++) {
			const node = state.branch[i];
			const latest = this.#layouts[i];
			if (node && (!latest || this.#stamps.get(node)! > this.#stamps.get(latest)!)) this.#layouts[i] = node;
		}
		if (tab === this.focused || (!this.focused && tab === this.#last)) this.#mirror(tab);
		// Its router's own state is set right after.
		queueMicrotask(() => this.#share());
		if (tab !== this.focused) this.#host.loaded();
	}

	#stamp(branch: RouterState['branch']): void {
		const now = performance.now();
		for (const node of branch) {
			if (!node || this.#stamps.has(node)) continue;
			this.#stamps.set(node, now);
			for (const uses of [node.server?.uses, node.universal?.uses]) if (uses && !this.#stamps.has(uses)) this.#stamps.set(uses, now);
		}
	}
	loadedAt(uses: object): number {
		return this.#stamps.get(uses) ?? 0;
	}

	/** The layout is one for all the tabs, and so is its data: the latest, unless it depends on the address. */
	#share(): void {
		for (const tab of this.#tabs.values()) {
			if (!tab.router || !tab.ready) continue;
			const { branch } = tab.router.current;
			let changed = false;
			for (let i = 0; i <= this.layout; i++) {
				const latest = this.#layouts[i];
				const own = branch[i];
				if (!latest || !own || own === latest || own.loader !== latest.loader || bound(own) || bound(latest)) continue;
				tab.router.adopt(i, latest);
				changed = true;
			}
			if (!changed) continue;
			tab.compose(tab.router.current.branch);
			if (tab === this.focused) {
				this.#mirror(tab);
				this.kit.update_page({ data: tab.page.data });
			}
		}
	}

	async elsewhere(tab: RetainedTab, route: { layouts: ([boolean, unknown] | undefined)[] }, options: Where): Promise<boolean> {
		const path = pathOf(options.url);
		if (this.#host.keepsAlive(path)) {
			if (tab.ready) this.#host.open(path);
			else {
				// The tab itself, redirected there: it's one with a view of its own.
				this.#host.update(tab.id, { path });
				this.close(tab.id);
				this.#host.activate(tab.id);
			}
			return true;
		}
		for (let i = 0; i <= this.layout; i++) if (route.layouts[i]?.[1] !== this.#layouts[i]?.loader) return this.#leave(tab, options);
		return false;
	}

	/** To a page without the tabs' layout: the window's router goes there, and the tabs go with their layout. */
	async #leave(tab: RetainedTab, options: Where): Promise<true> {
		this.#mirror(tab);
		const again = options.type === 'enter' || options.type === 'popstate';
		await this.kit.leave({ ...options, ...(again && { type: 'goto', replace_state: options.type === 'popstate' }) });
		return true;
	}

	/** An error in the tabs' layout itself, or above: the window's page. */
	leaves(result: Result): boolean {
		let to: RenderNode | undefined = this.kit.props.tree;
		let from: RenderNode | undefined = result.props.tree;
		for (let i = 0; i < this.depth; i++) {
			to = to?.child;
			from = from?.child;
			if (from?.component !== to?.component) {
				this.kit.current = result.state;
				this.kit.apply(result);
				return true;
			}
		}
		return false;
	}

	broke(tab: RetainedTab, _reset: () => void): void {
		// SvelteKit wrote the error on the window's page.
		if (this.focused && this.focused !== tab) this.kit.update_page(pageOf(this.focused.page));
	}

	// --- Asked by SvelteKit's exports and the window's router (kit.ts) ---

	context(): RetainedTab | undefined {
		return contextTab();
	}

	/** The tab a call is for, when it doesn't say: the component running, the event being handled, the tab in focus. */
	current(): RetainedTab | null {
		return running() ?? this.#front;
	}

	/** The router for a call that doesn't say its tab: the component running, the event being handled, the tab in focus. */
	router(name = ''): Router | undefined {
		if (!this.create) return;
		const tab = this.current();
		if (tab) return tab.router ?? undefined;
		// Another site's tab in front: a navigation takes the window back to the page it left.
		if (!/goto|State/.test(name)) return this.#last?.router ?? undefined;
		if (!this.#last || this.#tabs.get(this.#last.id) !== this.#last) return { [name]: (url: string | URL) => void this.#host.open(pathOf(new URL(url, location.href))) } as unknown as Router;
		this.#host.activate(this.#last.id);
		return this.#last.router ?? undefined;
	}

	/** The tab in the pane in focus: also while its first page loads, the one before still on screen. */
	get #front(): RetainedTab | null {
		const active = this.#tabs.get(this.#host.activeId ?? '');
		return active?.router ? active : this.focused;
	}

	/** What `enhance` does with an answer, for the tab of its form: nothing if it comes once that tab is gone. */
	form(element: Element, from: Record<string, Fn>): Record<string, Fn> | undefined {
		const tab = contextTab() ?? tabOf(element);
		if (!tab) return;
		return Object.fromEntries(
			// Gone: it's said to be there already, so that `enhance` doesn't go there.
			Object.entries(from).map(([name, fn]) => [name, tab.calls(name, fn, { own: name !== 'refreshAll', none: name === 'is_current_location' })]),
		);
	}

	/** A click, a submit, the pointer over a link: for the router of the tab it's in, else of the tab in focus. */
	event(type: string, event: Event): boolean {
		if (!this.create) return false;
		const own = tabOf(event.composedPath()[0]);
		if (own) {
			if (own !== this.focused && (type === 'click' || type === 'submit')) this.#host.activate(own.id);
			own.dispatch(type, event);
			return true;
		}
		if (this.#front) this.#front.dispatch(type, event);
		else if (type === 'click' || type === 'submit') this.#fromAside(type, event);
		return true;
	}

	/** A link of the layout's, another site's tab in front: the tab at that address, else the last one goes there. */
	#fromAside(type: string, event: Event): void {
		const a = event.target instanceof Element ? event.target.closest('a[href]') : null;
		if (event.defaultPrevented || !(a instanceof HTMLAnchorElement) || a.origin !== location.origin) return;
		const at = [...this.#tabs.values()].find((tab) => tab.entry.url.href === a.href);
		if (at) {
			event.preventDefault();
			return this.#host.activate(at.id);
		}
		if (!this.#last || this.#tabs.get(this.#last.id) !== this.#last) {
			event.preventDefault();
			return void this.#host.open(pathOf(new URL(a.href)));
		}
		this.#host.activate(this.#last.id);
		this.#last.dispatch(type, event);
	}

	/** `invalidate`, `invalidateAll`, `refreshAll`: the pages on screen now, the others when they're back. */
	refresh(name: 'invalidate' | 'invalidateAll' | 'refreshAll', args: ArrayLike<any>): Promise<void> | undefined {
		if (!this.create) return;
		const since = performance.now();
		const first = this.focused ?? this.#last;
		if (!first?.router) return;
		const others: RetainedTab[] = [];
		for (const tab of this.#tabs.values()) {
			if (tab === first || !tab.ready) continue;
			if (tab.shown) others.push(tab);
			else this.#miss(tab, name === 'invalidate' ? { all: false, resources: [args[0]] } : { all: true, resources: [] }, since);
		}
		return (async () => {
			await first.router?.[name](...Array.from(args));
			// Then the other panes, which have the layout's new data already.
			await Promise.all(others.map((tab) => this.#quietly(tab, since, () => tab.router?.[name](...Array.from(args)))));
		})();
	}

	#miss(tab: RetainedTab, stale: Stale, since: number): void {
		if (!tab.stale) tab.since = since;
		tab.stale = { all: stale.all || !!tab.stale?.all, resources: [...(tab.stale?.resources ?? []), ...stale.resources] };
	}

	async #catchUp(tab: RetainedTab): Promise<void> {
		const { stale, since } = tab;
		tab.stale = null;
		await this.#quietly(tab, since, () => tab.router?.refresh_later(stale!));
	}

	async #quietly(tab: RetainedTab, since: number, run: () => Promise<unknown> | undefined): Promise<void> {
		tab.since = since;
		tab.quiet = true;
		try {
			await run();
		} finally {
			tab.since = 0;
			tab.quiet = false;
		}
	}

	// --- The window's history: the entries of its tabs, in the order they were seen ---

	#at = 0;
	#marks: (string | undefined)[] = [];
	/** The ids in entries already behind that have changed since. */
	#renamed = new Map<string, string>();
	/** Where it was before the last traversal, and the tab it brings back. */
	#from = 0;
	#arriving: string | null = null;
	#delta: number | undefined;
	#returning = false;
	#retry: ReturnType<typeof setTimeout> | undefined;

	/** The current entry is this tab's. */
	#mark(tab: RetainedTab): void {
		this.#put(tab, true);
	}

	#put(tab: RetainedTab, replace: boolean): void {
		const { entry } = tab;
		if (this.#write(tab.id, entry.key, entry.url.href, entry.state, replace)) tab.written = true;
	}

	/** The address of a tab with a view of its own: nothing goes there but the address. */
	aside(id: string, path: string, replace = false): void {
		const mark = (history.state as { desktopTab?: Mark } | null)?.desktopTab;
		const url = new URL(path, location.href);
		if (mark?.tab !== id || url.href !== location.href) this.#write(id, 0, url.href, null, replace || this.#arriving === id);
		this.#arriving = null;
		this.kit.update_page({ url });
	}

	#write(id: string, key: number, url: string, state: Record<string, unknown> | null, replace: boolean): boolean {
		replace ||= this.perTab;
		const at = replace ? this.#at : this.#at + 1;
		const desktopTab: Mark = { tab: id, key, at };
		clearTimeout(this.#retry);
		try {
			History.prototype[replace ? 'replaceState' : 'pushState'].call(history, { ...state, desktopTab }, '', url);
		} catch {
			// The browser's limit on these calls (a tab shortcut held down): once it's over.
			this.#retry = setTimeout(() => this.focused && this.#put(this.focused, replace), 1000);
			return false;
		}
		this.#at = at;
		this.#marks[at] = id;
		if (!replace) this.#marks.length = at + 1;
		this.#host.addressed();
		return true;
	}

	/** The tab in focus is another one: an entry of its own, unless its entry is where the window is. */
	#enter(tab: RetainedTab): void {
		const arriving = this.#arriving === tab.id;
		this.#arriving = null;
		const mark = (history.state as { desktopTab?: Mark } | null)?.desktopTab;
		if (mark?.key === tab.entry.key && location.href === tab.entry.url.href) return this.#host.addressed();
		// The entry of a closed tab is of no use to anyone.
		this.#put(tab, arriving || (!!mark && !this.#host.get(mark.tab)));
	}

	/** A tab's router wrote an entry. */
	wrote(tab: RetainedTab, replace: boolean): void {
		if (tab === this.focused) this.#put(tab, replace);
	}
	/** Its address, for its tab. */
	moved(tab: RetainedTab): void {
		const path = pathOf(tab.entry.url);
		if (this.#host.get(tab.id)?.path !== path) this.#host.update(tab.id, { path });
	}
	/** Its page cancelled a traversal. */
	takeBack(tab: RetainedTab): void {
		this.moved(tab);
		this.#returning = true;
		history.go(this.#from - this.#at);
	}

	popstate(event: PopStateEvent): boolean {
		const { desktopTab: mark, ...state } = (event.state ?? {}) as { desktopTab?: Mark } & Record<string, unknown>;
		if (this.#returning) {
			this.#returning = false;
			this.#at = mark?.at ?? this.#from;
			this.#host.addressed();
			return true;
		}
		if (!mark) return false; // not a tab's: from before the tabs were there
		if (this.perTab) {
			// The tabs' make no entry there: this one is from before another page's (`host.webview.goBack()`).
			if (this.focused) this.#put(this.focused, true);
			return true;
		}
		this.#from = this.#at;
		this.#at = mark.at;
		const like = this.#host.get(this.#renamed.get(mark.tab) ?? mark.tab);
		if (!like) {
			this.#skip();
			return true;
		}
		this.#delta = this.#at - this.#from;
		if (this.#host.isIsolated(like)) {
			this.#delta = undefined;
			this.#arriving = like.id;
			this.kit.update_page({ url: new URL(location.href) });
			this.#host.activate(like.id);
			return true;
		}
		const tab = this.#tabs.get(like.id) ?? this.#make(like.id, new URL(location.href));
		const same = tab === this.focused;
		// It moved while nobody was looking: Back comes to the tab, as it is now.
		if (mark.key !== tab.entry.key && (same || tab.written || !tab.ready)) tab.traverse({ key: mark.key, state, url: new URL(location.href) });
		if (same) {
			this.#delta = undefined;
			this.#host.addressed();
		} else {
			this.#arriving = tab.id;
			this.#host.activate(tab.id);
		}
		return true;
	}

	/** An entry of a closed tab: on to the next one that way, or back where it was. */
	#skip(): void {
		const step = this.#at < this.#from ? -1 : 1;
		let to = this.#at + step;
		while (this.#marks[to] !== undefined && !this.#host.get(this.#marks[to]!)) to += step;
		const none = to < 0 || (step > 0 && this.#marks[to] === undefined);
		this.#returning = none;
		const at = this.#at;
		if (!none) this.#at = this.#from; // as if from there
		history.go((none ? this.#from : to) - at);
	}

	/** The window reloads or closes: its own router asks the tab in focus, the others have their say too. */
	readonly #unloading = (event: BeforeUnloadEvent) => {
		for (const tab of this.#tabs.values()) if (tab !== this.focused) tab.dispatch('beforeunload', event);
	};
}
