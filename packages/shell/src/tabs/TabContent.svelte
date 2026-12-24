<!--
	The content of the <WindowTabs> around it: the page (`children`, your `{@render children()}`) for the
	tabs that are routes of the page, and each isolated tab's own web view (kept alive, hidden
	while another tab is shown).

	<TabContent class="h-full">{@render children()}</TabContent>
-->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { useTabs } from './tabs.svelte.ts';
	import { isolatedView } from './isolated.ts';
	import Skeleton from '../navigation/Skeleton.svelte';
	import { viewSkeletons, type Embedded } from '../navigation/pending.svelte.ts';
	import RetainedPage from './retained/RetainedPage.svelte';
	import SwipeOverlay from './SwipeOverlay.svelte';
	import type { SwipeRender } from './swipe.svelte.ts';
	import { SERVER_TAB } from './retained/group.svelte.ts';

	interface Props {
		class?: string;
		children: Snippet;
		embedded?: Embedded;
		/** A swipe back or forward over the page (`retain: { history: 'tab' }`). */
		swipe?: Snippet<[SwipeRender]>;
	}

	let { class: className = '', children, embedded, swipe }: Props = $props();
	const tabs = useTabs();
	const skeletons = viewSkeletons();
	// To a tab at another address of the same page: until it's there, the page on screen is the tab before's.
	if (skeletons) skeletons.covered = () => !tabs.retains && (tabs.activeId !== tabs.shown || !tabs.pageShown);
	const loading = $derived(tabs.activeId && tabs.activeId !== tabs.shown ? skeletons?.get(`${tabs.id}-${tabs.activeId}`) : undefined);
	// A sidebar link can take the window back from a kept-alive view to its own router.
	// At that address it may have no page mounted to draw the placeholder for it.
	const returning = $derived(!tabs.pageShown && !loading?.visible && !!skeletons?.page.visible);
	const isolated = $derived(tabs.items.filter((t) => tabs.isIsolated(t)));
	const labelled = $derived(tabs.shown ?? tabs.activeId);
</script>

{#if tabs.retains}
	<!-- Each tab's own page, one of them on screen. -->
	{#each tabs.retained?.pages ?? (tabs.pageRendered ? [SERVER_TAB] : []) as tab (tab)}
		<RetainedPage {tab} id={`${tabs.id}-panel-${tab.id}`} aria-labelledby={`${tabs.id}-tab-${tab.id}`} class={className}>{@render children()}</RetainedPage>
	{/each}
	{#if tabs.swipe}<SwipeOverlay swipe={tabs.swipe} children={swipe} />{/if}
{:else}
	<!-- The page, unless a view is on screen; not rendered at a kept-alive route (its view runs it). -->
	<div
		id={`${tabs.id}-panel`}
		role="tabpanel"
		aria-labelledby={labelled ? `${tabs.id}-tab-${labelled}` : undefined}
		data-sd-tabcontent
		class={className}
		hidden={!returning && (!tabs.pageShown || !!loading?.visible)}
	>
		{#if tabs.pageRendered}
			{@render children()}
		{:else if returning}
			<Skeleton pending={skeletons?.page} />
		{/if}
	</div>
{/if}
{#each isolated as t (t.id)}
	{@const shown = t.id === tabs.shown && !loading?.visible && !returning}
	{@const placeholder = t.id === tabs.activeId && loading?.visible}
	<div
		id={`${tabs.id}-panel-${t.id}`}
		role="tabpanel"
		aria-labelledby={`${tabs.id}-tab-${t.id}`}
		data-sd-tabview
		class={className}
		hidden={!shown && !placeholder}
		use:isolatedView={{ tabs, tab: t, active: t.id === tabs.activeId && !returning, shown, skeletons, suspended: tabs.suspended.has(t.id) }}
	>
		{#if placeholder}<Skeleton pending={loading} {embedded} />{/if}
	</div>
{/each}

<style>
	/* Hidden even with a display class (flex, grid) on it. */
	:global(:where([data-sd-tabcontent], [data-sd-tabview])[hidden]) {
		display: none !important;
	}
	/* Enter on a tab brings the keyboard here for a moment: the next Tab goes into the page. */
	:global(:where([data-sd-tabcontent]:focus)) {
		outline: none;
	}
</style>
