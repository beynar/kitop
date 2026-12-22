<!-- What's put once for the whole document, and serves every tab's page (tests/retain.test.ts): this route's
     stylesheet, the one of a component loaded on demand, a component's `css: 'injected'`, an element in <body>. -->
<script lang="ts">
	import Injected from '#lib/Injected.svelte';
	import { markOnce } from '#lib/once';

	let { params } = $props();
</script>

<h1>Cards {params.id}</h1>
<p class="route">The route's</p>
{#await import('#lib/Card.svelte') then { default: Card }}<Card />{/await}
<Injected />
<button class="mark" onclick={markOnce}>Mark</button>

<style>
	.route { color: rgb(10, 20, 30); }
</style>
