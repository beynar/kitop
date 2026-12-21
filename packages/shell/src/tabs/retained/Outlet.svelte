<!-- In SvelteKit's root, where a layout renders what's under it (kit.ts): the window's page, or in a tab
     that keeps its own (<WindowTabs retain>), the page of that tab's router. The same markup either way:
     the first tab's page is the one the server rendered. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { contextTab, provideDepth, type RenderNode } from './tab.svelte.ts';

	let { n, depth, node, view }: { n: RenderNode; depth: number; node: Snippet<[RenderNode, number, unknown]>; view?: unknown } = $props();
	// svelte-ignore state_referenced_locally
	const tab = view || typeof window === 'undefined' ? undefined : contextTab();
	// svelte-ignore state_referenced_locally
	provideDepth(depth + 1);
	const child = $derived((tab ? tab.child : n.child)!);
</script>

{@render node(child, depth + 1, tab?.view ?? view)}
