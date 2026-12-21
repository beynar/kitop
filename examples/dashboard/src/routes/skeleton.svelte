<script lang="ts">
	import { Skeleton } from 'entasis/skeleton';
</script>

<!-- The default for every page, including ones added later. Reports has its own. -->
<div class="@container grid gap-6 p-6" data-app-loading>
	<span class="sr-only" role="status">Loading page</span>
	<div class="grid gap-4 @min-[36rem]:grid-cols-2 @min-[74rem]:grid-cols-4">
		{#each [55, 42, 48, 65] as width}
			<div class="border-neutral-muted bg-surface-raised rounded-lg border p-4">
				<div class="flex h-5 items-center" style:width={width + '%'}><Skeleton class="h-3.5 w-full" /></div>
				<div class="mt-1 flex h-10 items-center"><Skeleton class="h-7 w-12" /></div>
				<div class="mt-1 flex h-6 items-center"><Skeleton class="h-3 w-3/4" /></div>
			</div>
		{/each}
	</div>
	<div class="border-neutral-muted bg-surface-raised rounded-lg border">
		<div class="border-neutral-muted flex h-14 items-center justify-between border-b px-4">
			<Skeleton class="h-4 w-24" />
			<Skeleton class="h-8 w-40 max-w-1/2 rounded-md" />
		</div>
		<div class="grid gap-3.5 p-4">
			{#each [24, 37, 30, 42, 29] as width}
				<div class="flex items-center justify-between">
					<div style:width={width + '%'}><Skeleton class="h-3.5 w-full" /></div>
					<Skeleton class="h-3.5 w-16" />
				</div>
			{/each}
		</div>
	</div>
</div>

<style>
	@media (prefers-reduced-motion: reduce) {
		[data-app-loading] :global([data-slot='skeleton']) { animation: none; }
	}
</style>
