<!-- A page that reads with remote queries, one of them read by every page like it (tests/retain.test.ts). -->
<script lang="ts">
	import { reading } from '#lib/read.remote';

	let { params } = $props();
	const own = $derived(reading(params.id));
	const shared = reading('shared');
	let draft = $state('');
	export const snapshot = { capture: () => draft, restore: (saved: string) => (draft = saved) };
	const seen = ((globalThis as { __read?: string[] }).__read ??= []);
	$effect(() => void seen.push(`${params.id} ${own.loading ? 'loading' : own.current}`));
</script>

<svelte:head><title>Read {params.id}</title></svelte:head>

<h1>Read {params.id}</h1>
{#await own}<p class="own">…</p>{:then count}<p class="own">{count}</p>{/await}
<p class="shared">{shared.current ?? '…'}</p>
<input class="draft" bind:value={draft} />
<p class="ready">{own.ready ? own.current : '…'}</p>
