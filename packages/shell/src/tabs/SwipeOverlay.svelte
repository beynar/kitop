<!-- A swipe back or forward, over the page it's for: your `swipe` snippet, or a bubble with an arrow that comes
     from the edge and grows until letting go goes there. Internal: <Panes> and <TabContent> render it. -->
<script lang="ts">
	import type { Snippet } from 'svelte';
	import { reducesMotion } from '../platform/bus';
	import type { Swipe, SwipeRender } from './swipe.svelte.ts';

	let { swipe, children }: { swipe: Swipe; children?: Snippet<[SwipeRender]> } = $props();

	/** The part of the page in the window. Fixed, wherever and at whatever scale that is (a transform around it). */
	function over(node: HTMLElement) {
		Object.assign(node.style, { left: '0', top: '0', width: '100px', height: '100px' });
		const from = node.getBoundingClientRect();
		const [across, down] = [from.width / 100 || 1, from.height / 100 || 1];
		const { left, top, width, height } = swipe.place(across, down);
		Object.assign(node.style, { left: `${(left - from.left) / across}px`, top: `${(top - from.top) / down}px`, width: `${width}px`, height: `${height}px` });
	}
	// Let go: it leaves where it was, a little larger.
	const leave = () => ({ duration: reducesMotion() ? 0 : 160, css: (t: number) => `opacity:${t};scale:${1.25 - 0.25 * t}` });
</script>

<div data-sd-swipe={swipe.direction} data-ready={swipe.progress === 1 || undefined} style:--sd-swipe-x="{swipe.x}px" style:--sd-swipe-y="{swipe.y}px" aria-hidden="true" {@attach over}>
	<!-- In no block of its own: the snippet's `out:` transition plays (they're local). -->
	{@render (children ?? bubble)(swipe)}
</div>

{#snippet bubble({ direction, progress }: SwipeRender)}
	<span data-sd-swipe-bubble style:--sd-swipe-progress={progress} out:leave>
		<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round">
			<path d={direction === 'back' ? 'M19 12H5m6-6-6 6 6 6' : 'M5 12h14m-6-6 6 6-6 6'} />
		</svg>
	</span>
{/snippet}

<style>
	[data-sd-swipe] {
		position: fixed;
		left: 0;
		top: 0;
		z-index: 3;
		overflow: clip;
		pointer-events: none;
	}
	:where([data-sd-swipe-bubble]) {
		--at: var(--sd-swipe-progress);
		position: absolute;
		top: 50%;
		display: grid;
		place-items: center;
		width: 40px;
		height: 40px;
		margin-top: -20px;
		border-radius: 50%;
		color: color-mix(in srgb, CanvasText calc(40% + 40% * var(--at)), transparent);
		background: Canvas;
		box-shadow: 0 0 0 0.5px color-mix(in srgb, CanvasText 18%, transparent), 0 2px 10px rgb(0 0 0 / 0.18);
		opacity: min(1, var(--at) * 4);
	}
	:where([data-sd-swipe='back'] [data-sd-swipe-bubble]) {
		left: 12px;
		transform: translateX(calc((var(--at) - 1) * 40px)) scale(calc(0.5 + 0.5 * var(--at)));
	}
	:where([data-sd-swipe='forward'] [data-sd-swipe-bubble]) {
		right: 12px;
		transform: translateX(calc((1 - var(--at)) * 40px)) scale(calc(0.5 + 0.5 * var(--at)));
	}
	:where([data-sd-swipe][data-ready] [data-sd-swipe-bubble]) {
		color: HighlightText;
		background: Highlight;
	}
	@supports (color: AccentColorText) {
		:where([data-sd-swipe][data-ready] [data-sd-swipe-bubble]) {
			color: AccentColorText;
			background: AccentColor;
		}
	}
</style>
