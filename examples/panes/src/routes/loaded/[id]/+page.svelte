<!-- A page whose `load` reads with remote queries (tests/retain.test.ts). -->
<script lang="ts">
	let { data } = $props();
</script>

<svelte:head><title>Loaded {data.id}</title></svelte:head>

<h1>Loaded {data.id}</h1>
<p class="count">{data.count}</p>
<p class="later">{data.later}</p>
<p class="cached">{data.cached}</p>
