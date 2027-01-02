<!--
	The window's tabs: SvelteKit routes in the title bar. Links, goto() and the sidebar move the
	active tab; ⌘-click, a middle click or target="_blank" open a tab; ⌘T and + open `newTab`; a
	`keepAlive` route keeps running in its own web view; titles are the pages' <title>; the
	Tab menu, ⌘W ⇧⌘T ⌃⇥ ⌘1–9, restore at launch, dragging a tab out into its own window.

	<WindowTabs {page} newTab="/" keepAlive={['/chat', '/terminal/[id]']}>
		{#snippet layout({ bar, content })}
			<header class="titlebar">{@render bar()}</header>
			<AppShell {sidebar}>{@render content()}</AppShell>
		{/snippet}
	</WindowTabs>

	In a kept-alive tab's own web view (the app again), it renders `page` alone.
-->
<script lang="ts">
	import { onDestroy, type Snippet } from 'svelte';
	import type { Embedded } from '../navigation/pending.svelte.ts';
	import type { WindowAnimation } from '../platform/index';
	import { TabGroup, forView, setTabs, type RestoreTabs, type TabLike, type TabRender } from './tabs.svelte.ts';
	import TabBar from './TabBar.svelte';
	import TabContent from './TabContent.svelte';
	import Panes from './Panes.svelte';
	import { connectPaneView } from './panes-drag.ts';
	import type { PaneResize } from './pane-edge.ts';
	import { keepPage, type DragLinks } from './link-drag.ts';
	import type { SwipeRender } from './swipe.svelte.ts';
	import { canRetain } from './retained/group.svelte.ts';

	type Tab = TabLike;
	type BarProps = { class?: string; label?: string; newTabLabel?: string; start?: Snippet; end?: Snippet };

	interface Props {
		/** The page: your layout's `children`. */
		page: Snippet;
		/** The page ⌘T and + open. Without it, no new tab. */
		newTab?: string;
		/** Routes that keep running when their tab isn't shown, as SvelteKit route ids. */
		keepAlive?: string[];
		/** Split the window into panes: a tab dragged to a side of a pane makes a new one, each pane with
		 *  its own bar, every tab in its own web view (its own process). `content` draws the panes,
		 *  bars included. Set once, at start. Default false. */
		split?: boolean;
		/** Keep each tab's page in the window, hidden while another is shown: back to it, nothing loads,
		 *  nothing is made again, and what was typed, scrolled or opened is as it was. With `split`, the
		 *  panes show these pages, under your one layout. `max`: how many are kept; beyond, the least
		 *  recently shown is let go and loads again. `history: 'tab'`: each tab goes back and forward in its
		 *  own pages, with `api.back()`, a two-finger swipe (macOS) or a mouse's side buttons; 'window'
		 *  (default): in one history for all. Set once, at start. Default false. */
		retain?: boolean | { max?: number; history?: 'window' | 'tab' };
		/** The smallest a pane gets when resized (px). Default 180. */
		minPaneSize?: number;
		/** Accessible name of the line between two panes. Default 'Resize panes'. */
		resizeLabel?: string;
		/** With `split` and `retain`, what a page shows when it can't follow: while the line between two panes is
		 *  dragged, the window resized or a sidebar next to the panes, a page too slow for it keeps its size until
		 *  the pointer rests. 'fade' (default): its edge fades away. 'blur': its edge is blurred. 'clip': it's cut.
		 *  'live': it follows at every frame, and what's dragged waits for it. */
		resize?: PaneResize;
		/** Restore the tabs at the next launch: the main window's (true, the default), or with 'windows' also
		 *  the windows tabs were moved to, open again where they were. `key`: whose tabs they are, the signed-in
		 *  user's id for example. Those saved under another key aren't restored, and are deleted. Read once: make
		 *  <WindowTabs> again when it changes, with {#key}. */
		restore?: RestoreTabs;
		/** Drag a tab out of the window (its own window, another window's bar). Default true. */
		detachable?: boolean | ((tab: Tab) => boolean);
		/** A link dragged onto a bar opens in a tab where the line is; with `split` and `retain`, onto a side of
		 *  a pane in a new one, onto its middle in a tab there, in front. What takes links in a page keeps
		 *  them: a place whose `dragover` is prevented, a field. `true` (default): the links ⌘-click opens in
		 *  a tab. A function says what a link opens: a path, or null for a link that isn't the tabs'. */
		dragLinks?: DragLinks;
		/** How the window a tab is dragged into comes in (macOS). Default true. */
		windowAnimation?: boolean | WindowAnimation;
		/** Keep a view ready for the next kept-alive tab (one web process, ~40 MB): it opens without
		 *  starting a process or the app. Default false. */
		prewarm?: boolean;
		/** Views running at once (kept-alive tabs, other sites): beyond, the least recently shown is
		 *  suspended, its page loading again when shown. Default: no limit. */
		maxViews?: number;
		/** A tab is closing: return false to keep it. */
		beforeClose?: (event: { tab: Tab; index: number }) => boolean | void;
		/** Its page has something that isn't saved (`beforeNavigate` or `beforeunload` cancelled): whether to
		 *  reload it all the same. Default: the system asks. */
		confirmReload?: (event: { tab: Tab; index: number }) => boolean | Promise<boolean>;
		/** The active tab changed. */
		onValueChange?: (event: { value: string; tab: Tab; index: number; reason: 'user' | 'missing' }) => void;
		/** The active tab's id (bindable). */
		value?: string;
		/** The tabs, for your code (bindable): items, active, open(path | url), close, activate… */
		api?: TabGroup<Tab>;
		/** Each tab (default: its title and a close button). */
		tab?: Snippet<[TabRender]>;
		/** A two-finger swipe back or forward going on (macOS, `history: 'tab'`), over the page it's for
		 *  (default: a bubble with an arrow, growing from the edge). */
		swipe?: Snippet<[SwipeRender]>;
		/** Where the bar and the content go (default: the bar above the content). */
		layout?: Snippet<[{ bar: Snippet<[BarProps?]>; content: Snippet<[{ class?: string; bar?: BarProps }?]>; api: TabGroup<Tab> }]>;
		/** The page in a tab's own web view. While it loads, the window uses this same
		 *  frame around its skeleton, with the destination in `target`. */
		embedded?: Embedded;
	}

	let {
		page,
		newTab,
		keepAlive,
		split = false,
		retain = false,
		minPaneSize = 180,
		resizeLabel,
		resize,
		restore = true,
		detachable = true,
		dragLinks = true,
		windowAnimation,
		prewarm = false,
		maxViews,
		beforeClose,
		confirmReload,
		onValueChange,
		value = $bindable(),
		api = $bindable(),
		tab,
		swipe,
		layout,
		embedded: embeddedSnippet,
	}: Props = $props();

	let items = $state<Tab[]>([]);
	const group: TabGroup<Tab> = new TabGroup<Tab>(
		() => ({
			split,
			retain,
			restore,
			keepAlive,
			detachable,
			dragLinks,
			windowAnimation,
			prewarm,
			maxViews,
			newTab: newTab === undefined ? undefined : () => ({ path: newTab }),
			onclose: (t) => beforeClose?.({ tab: t, index: group.items.findIndex((x: Tab) => x.id === t.id) }),
			confirmReload: (t) => confirmReload?.({ tab: t, index: group.items.findIndex((x: Tab) => x.id === t.id) }),
			onactivate: (t, reason) => onValueChange?.({ value: t.id, tab: t, index: group.items.findIndex((x: Tab) => x.id === t.id), reason }),
		}),
		{
			get items() {
				return items;
			},
			set items(next) {
				items = next ?? [];
			},
			get active() {
				return value;
			},
			set active(next) {
				value = next;
			},
		},
	);
	// In a kept-alive tab's view (and when the server renders for one): the page alone.
	const inView = forView();
	// What `layout` gets: the bar and the content, to put where they go.
	const parts = () => ({ bar, content, api: group }) as unknown as Parameters<NonNullable<typeof layout>>[0];
	setTabs(group);
	// One bar when the panes can't be drawn as asked (`retain`, with a SvelteKit it doesn't know).
	const paned = !!group.panes;
	// svelte-ignore state_referenced_locally
	const inPane = split && !(retain && !canRetain());
	onDestroy(() => group.retained?.dispose());
	// In the browser only: a bound prop written while the server renders makes Svelte render the
	// whole page again — and the discarded pass never runs its onDestroy (what components
	// registered there stays, request after request).
	if (typeof window !== 'undefined') api = group;
	$effect(() => group.connect());
	$effect(keepPage);
	// A pane's page: its window hears where its router goes and which tabs it asks for.
	$effect(() => (inView && inPane ? connectPaneView(keepAlive) : undefined));
	// On a split launch the server renders the window chrome first. Only the first
	// visible pane has a frame for the native launch layer to uncover.
	let firstPane = $state(false);
	$effect(() => {
		if (!inView && !firstPane && !group.retains && group.panes?.focused.shown) {
			firstPane = true;
			window.dispatchEvent(new Event('desktop:pane-shown'));
		}
	});
</script>

<svelte:head>
	<!-- Server-rendered as a view: it can be shown before hydration (see host/client.ts). -->
	{#if inView}<meta name="desktop-view" content="" />{/if}
	{#if paned && !group.retains && !inView && !firstPane}<meta name="desktop-panes" content="pending" />{/if}
</svelte:head>

{#snippet bar(props: BarProps = {})}
	{#if !paned}<TabBar {...props} {tab} />{/if}
{/snippet}

{#snippet content(props: { class?: string; bar?: BarProps } = {})}
	{#if paned}
		<Panes class={props.class} bar={props.bar} {tab} {minPaneSize} {resizeLabel} {resize} embedded={embeddedSnippet} {page} {swipe} />
	{:else}
		<TabContent class={props.class} embedded={embeddedSnippet} {swipe}>{@render page()}</TabContent>
	{/if}
{/snippet}

{#if inView}
	{#if embeddedSnippet}{@render embeddedSnippet({ page })}{:else}{@render page()}{/if}
{:else if layout}
	{@render layout(parts())}
{:else}
	{@render bar()}
	{@render content()}
{/if}
