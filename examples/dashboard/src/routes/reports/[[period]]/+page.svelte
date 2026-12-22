<script lang="ts">
	import { stackIcon } from 'entasis/icons/stack';
	import { creditCardIcon } from 'entasis/icons/creditCard';
	import { compassIcon } from 'entasis/icons/compass';
	import { bookOpenIcon } from 'entasis/icons/bookOpen';
	import { lightningIcon } from 'entasis/icons/lightning';
	import { arrowClockwiseIcon } from 'entasis/icons/arrowClockwise';
	import { arrowSquareOutIcon } from 'entasis/icons/arrowSquareOut';
	import { navigating, page } from '$app/state';
	import type { PageProps } from './$types';
	import '../report.css';

	let { data }: PageProps = $props();
	const report = $derived(data.month ? '/reports/month' : '/reports');
	// Another query, or Refresh: this page stays while its load runs again, and says so.
	const rereading = $derived(navigating.to?.url.pathname === page.url.pathname);
	const icons = [stackIcon, creditCardIcon, compassIcon, bookOpenIcon, lightningIcon];
	const stats = $derived([
		['Completed', data.done],
		['Remaining', data.total - data.done],
		['Completion rate', Math.round(100 * data.done / data.total) + '%']
	]);
</script>

<svelte:head><title>Reports</title></svelte:head>

<div class="report text-neutral transition-opacity {rereading ? 'opacity-60' : ''}" aria-busy={rereading} data-report={data.month ? 'month' : data.last ? 'last' : 'current'} data-sveltekit-preload-data="off">
	<header>
		<nav aria-label="Report period" class="bg-surface-recessed flex max-w-full overflow-x-auto rounded-md p-0.5">
			<a href="/reports" aria-current={!data.month && !data.last ? 'page' : undefined}>This week</a>
			<a href="/reports?week=last" aria-current={data.last ? 'page' : undefined}>Last week</a>
			<a href="/reports/month" aria-current={data.month ? 'page' : undefined}>This month</a>
		</nav>
		<div class="flex items-center gap-2">
			<a href={report} class="state-layer border-neutral-muted bg-surface-raised inline-flex h-8 items-center gap-1.5 rounded-md border px-3 text-sm">
				{@render arrowClockwiseIcon({ class: 'size-4' })} Refresh
			</a>
			<a href={report} target="_blank" aria-label="Open report in a new tab" title="Open report in a new tab" class="state-layer border-neutral-muted bg-surface-raised grid size-8 place-items-center rounded-md border">
				{@render arrowSquareOutIcon({ class: 'size-4' })}
			</a>
		</div>
	</header>

	<dl>
		{#each stats as [label, value]}
			<div class="border-neutral-muted bg-surface-raised rounded-lg border p-4">
				<dt class="text-neutral-readable h-5 text-sm leading-5">{label}</dt>
				<dd class="mt-1 h-10 text-3xl leading-10 font-semibold tabular-nums">{value}</dd>
			</div>
		{/each}
	</dl>

	<section class="border-neutral-muted bg-surface-raised rounded-lg border">
		<h2 class="flex h-12 items-center px-4 font-medium">Project progress</h2>
		{#each data.projects as project, i (project.name)}
			<div class="project">
				<span class="bg-primary/10 text-primary grid size-8 place-items-center rounded-lg">
					{@render icons[i]!({ class: 'size-4' })}
				</span>
				<span class="truncate text-sm font-medium">{project.name}</span>
				<div class="bg-surface-recessed h-1.5 rounded-full">
					<div class="bg-primary h-full rounded-full" style:width={100 * project.done / project.total + '%'}></div>
				</div>
				<span class="text-right text-sm tabular-nums">{project.done} <span class="text-neutral-readable">/ {project.total}</span></span>
			</div>
		{/each}
	</section>
	<div class="flex flex-wrap items-center justify-between gap-2 text-sm">
		<p class="text-neutral-readable text-xs">Reports take 1.4 seconds. Last week opens immediately.</p>
		<a class="text-primary font-medium hover:underline" href="/?refresh=1">Refresh overview →</a>
	</div>
</div>

<style>
	nav a {
		white-space: nowrap;
		padding: 0.25rem 0.75rem;
		border-radius: 0.375rem;
		font-size: 0.8125rem;
		color: var(--color-neutral-readable);
	}
	nav a[aria-current] {
		background: var(--color-surface-raised);
		color: var(--color-neutral);
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.08);
	}
</style>
