<script module lang="ts">
	import { initPlatform } from 'kitop/platform';

	// The app's files read slowly, for a tab shown before the saved ones are back (tests/restore.test.ts).
	if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('slow')) {
		const { post } = (globalThis as unknown as { __shell: { post(request: string): void } }).__shell;
		initPlatform({ platformCall: (request) => (setTimeout(() => post(request), request.includes('"op":"read"') ? 500 : 0), '{"pending":true}') });
	}
</script>

<script lang="ts">
	import '../app.css';
	import { onMount, setContext } from 'svelte';
	import { fade } from 'svelte/transition';
	import { beforeNavigate, invalidate, invalidateAll, refreshAll } from '$app/navigation';
	import { navigating, page as current } from '$app/state';
	import * as inModule from '#lib/kept.svelte';
	import { WindowTabs, type DragLinks, type SwipeRender, type TabGroup, type TabLike } from 'kitop/tabs';

	let { children, data } = $props();
	setContext('greeting', () => `Hello from the layout, load ${data.layoutLoads}`);
	let tabs = $state<TabGroup<TabLike>>();
	let active = $state<string>();
	// For the tests: the tabs, and the active one set from outside.
	$effect(() => {
		Object.assign(globalThis, { __tabs: tabs, __setValue: (id: string) => (active = id), __invalidateAll: invalidateAll, __invalidate: invalidate, __refreshAll: refreshAll, __module: inModule, __pageUrl: () => current.url.pathname, __pageState: () => current.state, __navigating: () => navigating.type });
	});

	// VITE_PANES_RETAIN=1: the panes show the pages of this window, kept (tests/retain.test.ts). `account`: everything
	// under the {#key} is made again for another one.
	const retain = import.meta.env.VITE_PANES_RETAIN === '1' && { max: Number(import.meta.env.VITE_PANES_MAX) || undefined, history: import.meta.env.VITE_PANES_HISTORY === 'tab' ? ('tab' as const) : undefined };
	const signedIn = typeof document !== 'undefined' && document.documentElement.dataset.account;
	let account = $state(signedIn || 'ann');
	$effect(() => void Object.assign(globalThis, { __setAccount: (name: string) => (account = name) }));
	// A tab opened at once, as for a link that launched the app (tests/restore.test.ts).
	onMount(() => {
		const early = sessionStorage.getItem('early');
		sessionStorage.removeItem('early');
		if (early) tabs!.open(...(JSON.parse(early) as Parameters<TabGroup<TabLike>['open']>));
	});
	// A swipe drawn by the app (tests/history.test.ts).
	let ownSwipe = $state(false);
	$effect(() => void Object.assign(globalThis, { __setOwnSwipe: (own: boolean) => (ownSwipe = own) }));
	// What isn't saved in a page: the tests answer (tests/retain.test.ts), or the system asks.
	let answers = $state<() => boolean | Promise<boolean>>();
	$effect(() => void Object.assign(globalThis, { __setAnswers: (fn?: typeof answers) => (answers = fn) }));
	// Which links open where they're dropped: a rule of the app's (tests/link-drag.test.ts).
	let dragLinks = $state.raw<DragLinks>(true);
	$effect(() => void Object.assign(globalThis, { __setDragLinks: (rule: DragLinks = true) => (dragLinks = rule) }));
	// What a page too slow to follow the line shows (tests/retain.test.ts).
	let resize = $state<'fade' | 'blur' | 'clip' | 'live'>();
	$effect(() => void Object.assign(globalThis, { __setResize: (look?: typeof resize) => (resize = look) }));
	beforeNavigate((navigation) => (globalThis as any).__guard?.(navigation));
	onMount(() => void ((globalThis as any).__layouts = ((globalThis as any).__layouts ?? 0) + 1));

	const threads = ['Voice models', 'Usage limits', 'Release notes', 'Native menus'];
	// VITE_PANES_SPLIT=0: one bar for the window.
	const split = import.meta.env.VITE_PANES_SPLIT !== '0';
	const pathOf = (i: number) => `/threads/${i + 1}`;
</script>

{#snippet mySwipe({ tab, direction, progress, x, y }: SwipeRender)}
	<p class="own-swipe" style:position="absolute" style:margin="0" style:left="{x}px" style:top="{y}px" out:fade={{ duration: 300 }}>{tab} {direction} {progress.toFixed(2)}</p>
{/snippet}

<!-- Every tab in its own web view. Drag one to a side of a pane to split it, or use ⌘\ and ⇧⌘\. -->
{#key account}
	<WindowTabs page={children} newTab="/" {split} restore={signedIn ? { key: account, windows: true } : true} {retain} keepAlive={['/live', '/live/[id]', '/numbers/[n=int]']} prewarm={import.meta.env.VITE_PANES_PREWARM === '1'} swipe={ownSwipe ? mySwipe : undefined} confirmReload={answers} {dragLinks} {resize} bind:api={tabs} bind:value={active}>
		{#snippet layout({ bar, content, api })}
			<div class="shell">
				<nav class="sidebar">
					<a href="/" aria-current={current.url.pathname === '/' ? 'page' : undefined}>Overview</a>
					<h2>Threads</h2>
					{#each threads as title, i}
						<!-- A link moves the active tab of the pane in focus; ⌘-click opens a tab, and so does dragging
						     it onto a bar, a side of a pane or, with `retain`, its middle. -->
						<a href={pathOf(i)} aria-current={current.url.pathname === pathOf(i) ? 'page' : undefined}>{title}</a>
					{/each}
					<!-- keepAlive: its one tab, wherever it is. -->
					<a href="/live" aria-current={current.url.pathname === '/live' ? 'page' : undefined}>Live</a>
					<details class="menu"><summary>Menu</summary><p>Over the panes, with <code>retain</code></p></details>
					<h2>Panes</h2>
					<button onclick={() => api.split('right')}>Split right</button>
					<button onclick={() => api.split('bottom')}>Split down</button>
					<button onclick={() => api.open('https://svelte.dev/docs/svelte/overview', { split: 'right', reuse: false })}>Svelte docs, beside</button>
				</nav>
				{#if split}
					{@render content({ class: 'panes', bar: { class: 'pane-bar', label: 'Open pages' } })}
				{:else}
					<div class="one">{@render bar({ class: 'pane-bar', label: 'Open pages' })} {@render content({ class: 'panes' })}</div>
				{/if}
			</div>
		{/snippet}

		<!-- A tab's own web view runs the app again: there it's the page alone. -->
		{#snippet embedded({ page })}
			<main class="page">{@render page()}</main>
		{/snippet}
	</WindowTabs>
{/key}
