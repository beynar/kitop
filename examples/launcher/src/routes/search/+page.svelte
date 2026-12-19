<script lang="ts">
	import { onMount, tick } from 'svelte';
	import PopoverContent from '@kitop/shell/platform/PopoverContent.svelte';
	import { search } from '#lib/search.remote.ts';
	import type { Hit } from '#lib/hit.ts';

	let text = $state('');
	let hits = $state<Hit[]>([]);
	let selected = $state(0);
	let input = $state<HTMLInputElement>();
	let list = $state<HTMLElement>();

	// One search per pause in the typing; an answer to an older query is dropped.
	let latest = 0;
	$effect(() => {
		const q = text.trim();
		const n = ++latest;
		const timer = setTimeout(async () => {
			const found = q.length < 2 ? [] : await search(q);
			if (n !== latest) return;
			hits = found;
			selected = 0;
		}, 60);
		return () => clearTimeout(timer);
	});

	// Each time the panel shows: the field takes the keys, its text selected, as in Spotlight.
	function focus() {
		input?.focus();
		input?.select();
	}
	onMount(() => {
		focus();
		return host.popover.onShown(({ id }) => {
			if (id === host.currentPopover()?.id) focus();
		});
	});

	async function move(by: number) {
		if (!hits.length) return;
		selected = (selected + by + hits.length) % hits.length;
		await tick();
		list?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
	}

	async function open(hit: Hit | undefined, how: 'open' | 'reveal' | 'preview' = 'open') {
		if (!hit) return;
		if (how === 'preview') return host.shell.previewFile([hit.path]);
		await host.closePopover();
		if (how === 'reveal') await host.shell.showItemInFolder(hit.path);
		else await host.shell.openPath(hit.path);
	}

	function onkeydown(e: KeyboardEvent) {
		if (e.key === 'ArrowDown' || (e.ctrlKey && e.key === 'n')) move(1);
		else if (e.key === 'ArrowUp' || (e.ctrlKey && e.key === 'p')) move(-1);
		else if (e.key === 'Enter') open(hits[selected], e.metaKey ? 'reveal' : 'open');
		else if (e.metaKey && e.key === 'y') open(hits[selected], 'preview');
		else return;
		e.preventDefault();
	}
</script>

<!-- Escape closes the panel natively. -->
<PopoverContent padding="0">
	<div class="launcher">
		<input bind:this={input} bind:value={text} {onkeydown} placeholder="Search files and apps…" spellcheck="false" autocomplete="off" />
		{#if hits.length}
			<ul bind:this={list} role="listbox" aria-label="Results">
				{#each hits as hit, i (hit.path)}
					<!-- The keys go to the field above (↑ ↓ ↵), as in Spotlight: the rows are for the mouse. -->
					<!-- svelte-ignore a11y_click_events_have_key_events -->
					<li role="option" aria-selected={i === selected} onmousemove={() => (selected = i)} onclick={() => open(hit)}>
						<span class="kind {hit.kind}" aria-hidden="true"></span>
						<span class="name">{hit.name}</span>
						<span class="where">{hit.where}</span>
					</li>
				{/each}
			</ul>
			<footer><kbd>↵</kbd> Open <kbd>⌘↵</kbd> Show in Finder <kbd>⌘Y</kbd> Quick Look <kbd>esc</kbd> Close</footer>
		{:else if text.trim().length >= 2}
			<p class="empty">No results</p>
		{/if}
	</div>
</PopoverContent>

<style>
	:global(html, body) {
		margin: 0;
		background: transparent;
		color-scheme: light dark;
		font: 14px/1.4 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
	}
	.launcher {
		--muted: light-dark(#0008, #fff8);
		--selection: light-dark(#0000ff14, #ffffff1f);
		--line: light-dark(#0000001a, #ffffff1a);
		color: light-dark(#000d, #fffe);
		user-select: none;
	}
	input {
		box-sizing: border-box;
		width: 100%;
		padding: 18px 20px;
		border: 0;
		outline: 0;
		background: transparent;
		color: inherit;
		font: inherit;
		font-size: 22px;
	}
	ul {
		max-height: 396px;
		margin: 0;
		padding: 6px;
		overflow-y: auto;
		list-style: none;
		border-top: 1px solid var(--line);
	}
	li {
		display: flex;
		align-items: center;
		gap: 10px;
		height: 44px;
		padding: 0 12px;
		border-radius: 8px;
		cursor: default;
	}
	li[aria-selected='true'] {
		background: var(--selection);
	}
	.name {
		flex-shrink: 0;
		max-width: 50%;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.where {
		overflow: hidden;
		color: var(--muted);
		font-size: 12px;
		text-overflow: ellipsis;
		white-space: nowrap;
		direction: rtl;
		text-align: left;
	}
	.kind {
		flex-shrink: 0;
		width: 20px;
		height: 20px;
		border-radius: 5px;
		background: var(--muted);
		mask: var(--icon) center / 18px no-repeat;
	}
	.kind.app {
		--icon: url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="3" y="3" width="18" height="18" rx="5"/></svg>');
		background: #5f62ef;
	}
	.kind.folder {
		--icon: url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M2 6a2 2 0 0 1 2-2h5l2 2h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z"/></svg>');
		background: #3b9cf0;
	}
	.kind.file {
		--icon: url('data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M5 2h9l5 5v15H5z"/></svg>');
	}
	footer {
		display: flex;
		gap: 6px;
		align-items: center;
		padding: 8px 16px;
		border-top: 1px solid var(--line);
		color: var(--muted);
		font-size: 12px;
	}
	kbd {
		margin-left: 8px;
		padding: 1px 5px;
		border-radius: 4px;
		background: var(--selection);
		font: inherit;
	}
	kbd:first-child {
		margin-left: 0;
	}
	.empty {
		margin: 0;
		padding: 14px 20px;
		border-top: 1px solid var(--line);
		color: var(--muted);
	}
</style>
