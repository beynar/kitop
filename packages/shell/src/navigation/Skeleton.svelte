<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { Embedded, Pending } from './pending.svelte.ts';

	let { pending, children, embedded }: { pending?: Pending; children?: Snippet; embedded?: Embedded } = $props();
	const visible = $derived(pending?.visible);

	function coverPage(end: HTMLElement) {
		let start = end.previousElementSibling;
		while (start && !start.hasAttribute('data-kitop-skeleton')) start = start.previousElementSibling;
		if (!(start instanceof HTMLElement)) return;
		// Kit records the scroll position for Back after the server responds. A short skeleton
		// mustn't collapse the document and reset it. Start its content in the visible area.
		if (window.scrollY > 0) {
			start.style.display = 'block';
			const offset = -start.getBoundingClientRect().top;
			if (offset > 0) {
				start.style.boxSizing = 'border-box';
				start.style.paddingTop = `${offset}px`;
				start.style.minHeight = `${offset + window.innerHeight}px`;
			} else start.style.display = 'contents';
		}
		end.setAttribute('data-kitop-page-end', '');

		// CSS hides sibling elements, but a page may also output text directly. Leave the
		// actual text nodes in Svelte's hands and restore their latest values on cancellation.
		const saved = new Map<Node, string>();
		const changed = (records: MutationRecord[]) => {
			for (const r of records) if (r.type === 'characterData') saved.delete(r.target);
		};
		const observer = new MutationObserver((records) => {
			changed(records);
			hide();
		});
		function hide() {
			observer.disconnect(); // don't observe our own writes
			if (!end.parentNode || start?.parentNode !== end.parentNode) return;
			observer.observe(end.parentNode, { childList: true });
			for (let node = start.nextSibling; node && node !== end; node = node.nextSibling) {
				if (!(node instanceof Text)) continue;
				if (node.data) {
					saved.set(node, node.data);
					node.data = '';
				}
				observer.observe(node, { characterData: true });
			}
		}
		hide();
		return () => {
			changed(observer.takeRecords());
			observer.disconnect();
			for (const [node, text] of saved) node.nodeValue = text;
		};
	}
</script>

{#if visible}
	<svelte:boundary onerror={(error) => pending?.failed(error)}>
		<div data-kitop-skeleton={visible.props.route.id} aria-busy="true" style="display: contents">
			{#snippet skeleton()}
				<visible.component {...visible.props} />
			{/snippet}
			{#if embedded}
				{@render embedded({ page: skeleton, target: visible.props })}
			{:else}
				{@render skeleton()}
			{/if}
		</div>
	</svelte:boundary>
{/if}
{@render children?.()}
{#if children && visible}<template {@attach coverPage}></template>{/if}

<style>
	/* Only the page's own nodes, even in a layout with content after the page. Both markers
	   disappear when idle. No wrapper to change direct-child selectors or flex/grid layout. */
	:global([data-kitop-skeleton] ~ *:has(~ [data-kitop-page-end])) {
		display: none !important;
	}
</style>
