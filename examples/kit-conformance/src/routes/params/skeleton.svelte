<script lang="ts">
	import type { SkeletonProps } from 'kitop/navigation';
	let { route, params, url }: SkeletonProps = $props();
</script>

<p id="params-loading">{route.id} {params.slug} {url.searchParams.get('wait')}</p>
