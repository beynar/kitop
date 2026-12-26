<script lang="ts">
	import { page } from '$app/state';
	import { Skeleton } from 'entasis/skeleton';
	import type { SkeletonProps } from 'kitop/navigation';
	import './report.css';

	let { params, url }: SkeletonProps = $props();
</script>

<div class="report" lang={page.data.locale} data-report-loading>
	<span class="sr-only" role="status">Loading {params.period === 'month' ? 'this month’s' : url.searchParams.get('week') === 'last' ? 'last week’s' : 'this week’s'} report</span>
	<header>
		<Skeleton class="h-8 w-68 max-w-full rounded-md" />
		<div class="flex items-center gap-2">
			<Skeleton class="h-8 w-24 rounded-md" />
			<Skeleton class="size-8 rounded-md" />
		</div>
	</header>
	<div class="metrics">
		{#each [12, 10, 14] as width}
			<div class="border-neutral-muted bg-surface-raised rounded-lg border p-4">
				<div class="flex h-5 items-center"><Skeleton class="h-3 w-20 max-w-full" /></div>
				<div class="mt-1 flex h-10 items-center" style:width={width / 4 + 'rem'}><Skeleton class="h-7 w-full" /></div>
			</div>
		{/each}
	</div>
	<section class="border-neutral-muted bg-surface-raised rounded-lg border">
		<div class="flex h-12 items-center px-4"><Skeleton class="h-4 w-32" /></div>
		{#each [72, 60, 78, 64, 51] as width}
			<div class="project">
				<Skeleton class="size-8 rounded-lg" />
				<div style:width={width + '%'}><Skeleton class="h-3.5 w-full" /></div>
				<Skeleton class="h-1.5 w-full rounded-full" />
				<Skeleton class="h-3.5 w-12 justify-self-end" />
			</div>
		{/each}
	</section>
</div>

<style>
	@media (prefers-reduced-motion: reduce) {
		.report :global([data-slot='skeleton']) { animation: none; }
	}
</style>
