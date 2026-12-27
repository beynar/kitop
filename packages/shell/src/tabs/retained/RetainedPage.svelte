<!-- The page of a tab that keeps it: rendered in the window's tree, with the layout's contexts. -->
<script lang="ts" module>
	/** Longer than any app runs: an outro that never ends. Svelte keeps the element of a block going out,
	 *  pauses its effects, and takes it back when the block comes back in: that's a hidden tab. */
	const NEVER = 1e11;
	function hold(node: HTMLElement) {
		// Nothing moves: the browser has no reason to keep a clock running for it.
		requestAnimationFrame(() => node.getAnimations?.().forEach((a) => a.effect?.getTiming().duration === NEVER && a.pause()));
		return { delay: NEVER };
	}
</script>

<script lang="ts">
	import { untrack, type Snippet } from 'svelte';
	import type { HTMLAttributes } from 'svelte/elements';
	import Skeleton from '../../navigation/Skeleton.svelte';
	import { provideTab, type RetainedTab } from './tab.svelte.ts';
	import type { ServerTab } from './group.svelte.ts';

	let { tab, children, ...rest }: { tab: RetainedTab | ServerTab; children: Snippet } & HTMLAttributes<HTMLDivElement> = $props();
	// svelte-ignore state_referenced_locally
	const kept = 'group' in tab ? tab : undefined;
	if (kept) provideTab(kept);
	// Outside of what's paused: once drawn, before the browser paints.
	$effect(() => {
		if (kept?.shown) untrack(() => (kept.restore(), kept.refocus()));
	});
</script>

{#if tab.running}
	<div role="tabpanel" data-sd-tabcontent data-sd-retained {...rest} hidden={!tab.shown} {@attach kept?.mount} out:hold>
		<!-- A block between the two: the page's own transitions don't play when its tab comes and goes, or when it's
		     made again (`reload`). -->
		{#key kept?.made}
			{#if tab.ready}
				{@render children()}
			{:else}
				<Skeleton pending={kept?.pending} />
			{/if}
		{/key}
	</div>
{/if}
