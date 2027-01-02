<!--
	The panes of <WindowTabs split>: a tree of splits, each pane with its own bar. Internal: `content`
	renders it.

	Every tab's view is placed from one flat list, not from inside its pane: a tab moving to another
	pane keeps its view, and its page goes on running. Views are drawn over the page, so what shows
	while a tab is dragged is made room for: the view over a drop zone shrinks off it.
-->
<script lang="ts">
	import { onDestroy, tick, untrack, type Snippet } from 'svelte';
	import { useTabs, type TabLike, type TabRender } from './tabs.svelte.ts';
	import type { PaneLeaf, PaneNode, PaneSplit, PaneZone } from './panes.svelte.ts';
	import { isolatedView } from './isolated.ts';
	import Skeleton from '../navigation/Skeleton.svelte';
	import { viewSkeletons, type Embedded } from '../navigation/pending.svelte.ts';
	import { pointerDrag } from './pointer-drag.ts';
	import { crosses, watchWidths } from './pane-queries.ts';
	import { PanePace, REST } from './pane-pace.ts';
	import { holdContainers } from './pane-containers.ts';
	import { backgroundOf, softSide, type Soft, type PaneResize } from './pane-edge.ts';
	import { callPlatform } from '../platform/bus';
	import { webview as webviewStore } from '../platform/stores.svelte';
	import TabBar from './TabBar.svelte';
	import RetainedPage from './retained/RetainedPage.svelte';
	import SwipeOverlay from './SwipeOverlay.svelte';
	import type { SwipeRender } from './swipe.svelte.ts';
	import { SERVER_TAB, type ServerTab } from './retained/group.svelte.ts';
	import type { RetainedTab } from './retained/tab.svelte.ts';

	type BarProps = { class?: string; label?: string; newTabLabel?: string; start?: Snippet; end?: Snippet };

	interface Props {
		class?: string;
		bar?: BarProps;
		tab?: Snippet<[TabRender]>;
		embedded?: Embedded;
		/** The page, with `retain`: rendered once per tab. */
		page?: Snippet;
		minPaneSize?: number;
		/** Accessible name of the line between two panes. */
		resizeLabel?: string;
		/** What a page that can't keep up shows while it's resized. */
		resize?: PaneResize;
		/** A swipe back or forward over a pane. */
		swipe?: Snippet<[SwipeRender]>;
	}

	let { class: className = '', bar, tab, embedded, page, minPaneSize = 180, resizeLabel = 'Resize panes', resize = 'fade', swipe }: Props = $props();
	const tabs = useTabs();
	const skeletons = viewSkeletons();
	const isolated = (id: string) => {
		const t = tabs.get(id);
		return !!t && tabs.isIsolated(t);
	};
	const loading = (pane: PaneLeaf) => pane.active && isolated(pane.active) && pane.active !== pane.shown ? skeletons?.get(`${tabs.id}-${pane.active}`) : undefined;
	const panes = tabs.panes!;
	const edges = $derived(panes.edges());
	/** How far past the gap the line between two panes can be grabbed, each side (px). */
	const GRAB = 4;

	// What the panes held before this component: a tab gone since is gone, not one to wait for.
	let known = new Set(panes.panes.flatMap((p) => p.tabs));
	// Tabs changed by your code (bind:tabs): their panes follow. The active tab too (bind:value): its
	// pane shows it and has the focus, a tab that comes after its value included.
	$effect.pre(() => {
		const ids = tabs.items.map((t) => t.id);
		const active = tabs.activeId;
		untrack(() => {
			panes.reconcile(ids);
			const pane = active ? panes.paneOf(active) : undefined;
			// It was here and it's gone: what its pane shows now. (Not there yet: when it comes.)
			if ((active && !pane && known.has(active)) || (!active && panes.focused.active)) {
				const next = panes.focused.active;
				tabs.activeId = null;
				if (next) tabs.activate(next, 'missing');
			} else if (pane && (pane.active !== active || pane.id !== panes.focusedId)) tabs.activate(active!);
			known = new Set(ids);
			tabs.syncViews();
		});
	});

	/** A pane's box for its view: the body's, off the drop zone while a tab is dragged over it. */
	function boxOf(pane: string) {
		const b = placed(pane);
		if (!b) return null;
		// The page's CSS pixels, its zoom applied: what the window's coordinates are. The edges are
		// rounded, not the size: two panes' shared edge stays one.
		const zoom = webviewStore.zoom ?? 1;
		const x = Math.round(b.x * zoom);
		const y = Math.round(b.y * zoom);
		return { x, y, width: Math.round((b.x + b.width) * zoom) - x, height: Math.round((b.y + b.height) * zoom) - y };
	}
	function placed(pane: string): Box | null {
		const body = document.querySelector(`[data-sd-pane="${pane}"] > [data-sd-pane-body]`);
		if (!body) return null;
		const r = body.getBoundingClientRect();
		const box: Box = { x: r.left, y: r.top, width: r.width, height: r.height };
		const drop = panes.drop;
		if (!drop || drop.kind === 'bar') return box;
		if (drop.kind === 'center') return drop.pane === pane ? { x: box.x + 6, y: box.y + 6, width: Math.max(0, box.width - 12), height: Math.max(0, box.height - 12) } : box;
		if (drop.kind === 'side') return drop.pane === pane ? off(box, drop.zone, 0.5) : box;
		// A whole side of the window: every pane there makes room.
		const root = document.querySelector(`[data-sd-panes="${tabs.id}"]`)?.getBoundingClientRect();
		if (!root) return box;
		const band = (drop.zone === 'left' || drop.zone === 'right' ? root.width : root.height) * 0.25;
		return clip(box, drop.zone, root, band);
	}
	type Box = { x: number; y: number; width: number; height: number };
	const off = (b: Box, zone: PaneZone, share: number): Box =>
		zone === 'left' ? { ...b, x: b.x + b.width * share, width: b.width * (1 - share) }
		: zone === 'right' ? { ...b, width: b.width * (1 - share) }
		: zone === 'top' ? { ...b, y: b.y + b.height * share, height: b.height * (1 - share) }
		: { ...b, height: b.height * (1 - share) };
	function clip(b: Box, zone: PaneZone, root: DOMRect, band: number): Box {
		// A pane entirely in the band: nothing left of it (its view steps aside).
		if (zone === 'left') {
			const edge = root.left + band;
			return b.x >= edge ? b : { ...b, x: edge, width: Math.max(0, b.width - (edge - b.x)) };
		}
		if (zone === 'right') return { ...b, width: Math.max(0, Math.min(b.width, root.right - band - b.x)) };
		return { ...b, height: Math.max(0, Math.min(b.height, root.bottom - band - b.y)) };
	}

	// What a split's children share: its length without the boundaries.
	function lengthOf(split: PaneSplit): number {
		const el = document.querySelector(`[data-sd-split-id="${split.id}"]`);
		const line = el?.querySelector(':scope > [data-sd-splitter]');
		if (!el || !line) return 0;
		const r = el.getBoundingClientRect();
		const l = line.getBoundingClientRect();
		return split.direction === 'row' ? r.width - l.width * (split.children.length - 1) : r.height - l.height * (split.children.length - 1);
	}
	let rootNode: HTMLElement | undefined;
	/** How thick the boundaries are, by direction. */
	const gaps = () => {
		const of = (direction: 'row' | 'column') => {
			const r = rootNode?.querySelector(`[data-sd-splitter="${direction}"]`)?.getBoundingClientRect();
			return r ? (direction === 'row' ? r.width : r.height) : 0;
		};
		return { row: of('row'), column: of('column') };
	};
	function fit() {
		// The room for the tree: the first child of the panes, without their padding.
		const box = rootNode?.firstElementChild?.getBoundingClientRect();
		if (box) panes.fit({ width: box.width, height: box.height }, minPaneSize, gaps());
	}

	/** Calls back when the panes' bodies move without changing size (something above them got taller,
	 *  the padding around them changed): nothing observes that, whatever clips them, so they're looked
	 *  at a few times a second. */
	function watchPositions(node: HTMLElement, moved: () => void) {
		let at = '';
		const look = () => {
			let here = '';
			for (const body of node.querySelectorAll('[data-sd-pane-body]')) {
				const r = body.getBoundingClientRect();
				here += `${r.left} ${r.top} ${r.width} ${r.height} `; // its size too: a transform changes it unseen
			}
			if (at && here !== at) moved();
			at = here;
		};
		look();
		const timer = setInterval(look, 250);
		return () => clearInterval(timer);
	}

	// The window resized, the sidebar moved: panes move without a tab changing.
	function observe(node: HTMLElement) {
		rootNode = node;
		panes.rtl = getComputedStyle(node).direction === 'rtl';
		const stopWatching = watchPositions(node, () => panes.revision++);
		// The app's language changes it, not a size.
		const direction = setInterval(() => (panes.rtl = getComputedStyle(node).direction === 'rtl'), 250);
		// The page's zoom changes the size of everything in it, whoever changed it (a menu's zoom role).
		const zoomed = () => void webviewStore.refresh();
		// A field of the window's page chosen, or anything reached with the keyboard (the line between two
		// panes): a view coming on screen doesn't take the keyboard from it
		// (on Windows, not a request made before it was ready either).
		const chosen = (e: FocusEvent) => {
			if (!(e.target instanceof Element && e.target.matches('input, textarea, select, [contenteditable], [data-sd-splitter], :focus-visible'))) return;
			// In a pane's bar: what the keyboard does next (close, next tab) is about that pane.
			const pane = e.target.closest('[data-sd-pane]')?.getAttribute('data-sd-pane');
			if (pane && pane !== panes.focusedId) tabs.focus(pane, { keyboard: false });
			tabs.pageKeyboard = true;
			if (/Win/.test(navigator.platform)) void callPlatform('view', 'forgetFocus').catch(() => {});
		};
		addEventListener('focusin', chosen);
		let warned = false;
		const observer = new ResizeObserver(() => {
			// Pages are drawn in what the panes are given: nothing here, nothing shows, and nothing would say why.
			if (!warned && node.getBoundingClientRect().height < 1 && import.meta.env?.DEV) {
				warned = true;
				console.warn('[tabs] the panes have no height, so no page can show: give what `content` is rendered in a height, down from the window.');
			}
			panes.rtl = getComputedStyle(node).direction === 'rtl';
			fit();
			panes.revision++;
			zoomed();
		});
		observer.observe(node);
		addEventListener('resize', zoomed);
		return {
			destroy() {
				observer.disconnect();
				stopWatching();
				clearInterval(direction);
				removeEventListener('resize', zoomed);
				removeEventListener('focusin', chosen);
				rootNode = undefined;
			},
		};
	}
	// A pane's body moved without the panes changing (its bar got taller): its view follows.
	function observeBody(node: HTMLElement) {
		const observer = new ResizeObserver(() => {
			// The size `measure` found, and no view here to follow it: nothing to do again.
			const pane = panes.pane(node.parentElement?.getAttribute('data-sd-pane') ?? '');
			const at = pane && boxes[pane.id];
			if (at && !(pane.shown && isolated(pane.shown))) {
				const r = node.getBoundingClientRect();
				if (r.width === at.width && r.height === at.height) return;
			}
			panes.revision++;
		});
		observer.observe(node);
		return { destroy: () => observer.disconnect() };
	}
	// A pane made or gone: within the minimum too, once it's drawn.
	$effect(() => {
		void panes.panes.length;
		untrack(fit);
	});

	// `retain`: the pages are laid over their panes' bodies, from one flat list as the views are: a tab
	// moved to another pane keeps its elements, and only its box changes.
	type Placed = { left: number; top: number; width: number; height: number };
	let boxes = $state.raw<Record<string, Placed>>({});
	const measure = () => {
		const root = rootNode?.getBoundingClientRect();
		if (!root || !tabs.retains) return;
		const next: Record<string, Placed> = {};
		for (const pane of panes.panes) {
			// By its id: looking for it goes through every page.
			const r = document.getElementById(`${tabs.id}-pane-body-${pane.id}`)?.getBoundingClientRect();
			// Against its padding box, where it's positioned.
			if (r) next[pane.id] = { left: r.left - root.left - rootNode!.clientLeft, top: r.top - root.top - rootNode!.clientTop, width: r.width, height: r.height };
		}
		const from = [origin.left, origin.top];
		origin = { left: root.left, top: root.top };
		const room = `${root.width} ${root.height}`;
		const moved = !!lastRoom && room !== lastRoom;
		lastRoom = room;
		if (JSON.stringify(next) === JSON.stringify(boxes)) return;
		boxes = next;
		// The room they all have, changing at each frame: the window, a sidebar. From the second time: once alone,
		// every page takes its size, as it does at the second.
		if (moved && session !== 'line') {
			const now = performance.now();
			const frame = document.timeline.currentTime;
			if (!session && now - movedAt < REST && frame !== movedIn) hold('room', from);
			movedAt = now;
			movedIn = frame;
			clearTimeout(quiet);
			if (session) quiet = setTimeout(() => void letGo(), ROOM_REST);
		}
		draw();
	};
	/** Where the panes are in the window, and the room they had. */
	let origin = { left: 0, top: 0 };
	let lastRoom = '';
	let movedAt = -Infinity;
	/** Twice in one frame is once: a scrollbar that comes and goes. */
	let movedIn: unknown;
	let quiet: ReturnType<typeof setTimeout> | undefined;
	/** The room hasn't changed for this long (ms): it's over. A pointer that only stops for a moment goes on. */
	const ROOM_REST = 400;
	$effect(() => {
		void [panes.revision, panes.panes.length, JSON.stringify(panes.toJSON())];
		untrack(measure);
	});
	const paneShowing = (id: string) => panes.panes.find((p) => p.shown === id);
	/** Where it is, or was: a page out of sight keeps its size, and so its scroll. */
	const last = new Map<string, Placed>();
	function placeOf(t: RetainedTab | ServerTab): Placed | undefined {
		const pane = paneShowing(t.id);
		const box = (pane && boxes[pane.id]) ?? last.get(t.id);
		if (box) last.set(t.id, box);
		return box;
	}
	function styleOf(t: RetainedTab | ServerTab): string {
		const box = placeOf(t);
		return box ? `left:${box.left}px;top:${box.top}px;width:${box.width}px;height:${box.height}px` : '';
	}
	/** Sizes changing at each frame: a line dragged, or the room they all have. */
	let session: 'line' | 'room' | null = null;
	/** Meanwhile: the size each page has, its pane's or an earlier one. The page's own layout is what takes
	 *  long, not its pane's: that one goes with the line and clips it. */
	let drawn = $state.raw<Record<string, Placed> | null>(null);
	const pace = new PanePace();
	let draws = 0;
	/** The pages that can take their pane's size now do; the others once it rests. */
	function draw(rests = false) {
		if (!drawn || !session) return;
		const next = { ...drawn };
		const waiting: string[] = [];
		for (const t of tabs.retained?.pages ?? []) {
			const box = t.shown && placeOf(t);
			if (!box) next[t.id] && (freePage(t.id), delete next[t.id]);
			else if (!next[t.id]) sizePage(t.id, (next[t.id] = box)), started.set(t.id, inWindow(box)); // on screen since the press
			else if (next[t.id]!.width !== box.width || next[t.id]!.height !== box.height) waiting.push(t.id);
		}
		const now = resize === 'live' ? waiting : pace.next(waiting, rests);
		// Its containers, from the first time its width changes: its height alone is nothing to them.
		for (const id of now) if (next[id]!.width !== last.get(id)!.width) unplug(id);
		// Every size first, and what it changes after: laid out once.
		for (const id of now) sizePage(id, (next[id] = last.get(id)!));
		for (const id of now) unplugged.get(id)?.sync();
		drawn = next;
		soften(waiting.filter((id) => !now.includes(id)));
		const mine = ++draws;
		if (now.length === waiting.length) return;
		const again = () => requestAnimationFrame(() => mine === draws && draw(true));
		if (rests) again();
		else setTimeout(again, REST);
	}
	/** Each frame of it, timed: asked for before anything else of it, so from its start, and a timer
	 *  comes once it's done, with its styles, its layout, what observes sizes and its paint. */
	let clock = 0;
	function time() {
		clock = requestAnimationFrame(time);
		const from = performance.now();
		// What a page did since: something came in, and a container has another width.
		for (const containers of unplugged.values()) containers?.sync();
		setTimeout(() => pace.frame(performance.now() - from));
	}
	const pageOf = (id: string) => document.getElementById(`${tabs.id}-panel-${id}`);
	/** A size of its own for a page, or none: its pane's. */
	function sizePage(id: string, size?: Placed) {
		const page = pageOf(id);
		if (!page) return;
		const { style } = page;
		style.boxSizing = size ? 'border-box' : '';
		style.width = size ? `${size.width}px` : '';
		style.height = size ? `${size.height}px` : '';
		style.translate = '';
	}
	function freePage(id: string) {
		sizePage(id);
		unplugged.get(id)?.stop();
		unplugged.delete(id);
	}
	/** The size containers in each page, answered for meanwhile; null when they can't be. */
	const unplugged = new Map<string, ReturnType<typeof holdContainers>>();
	function unplug(id: string) {
		const page = pageOf(id);
		if (page && !unplugged.has(id)) unplugged.set(id, holdContainers(page));
	}
	/** Meanwhile: the width each tab's container has, and what in its page sees it change. */
	let held: { widths: Map<string, number>; watch: ReturnType<typeof watchWidths> } | null = null;
	/** A page or its styles changed meanwhile. */
	let looked = $state(0);
	function hold(what: NonNullable<typeof session>, from = [origin.left, origin.top], row = false) {
		session = what;
		const widths = new Map<string, number>();
		const containers = new Map<string, Element>();
		const sizes: Record<string, Placed> = {};
		const pages = tabs.retained?.pages ?? [];
		started.clear();
		for (const t of pages) {
			const was = t.shown ? last.get(t.id) : undefined;
			const box = was && placeOf(t);
			const container = pageOf(t.id)?.closest('[data-sd-pane-container]');
			if (!box?.width || !container) continue;
			widths.set(t.id, box.width);
			containers.set(t.id, container);
			started.set(t.id, inWindow(was, from));
			sizePage(t.id, (sizes[t.id] = box));
		}
		// At the press, where nothing moves yet.
		if (row) for (const id in sizes) unplug(id);
		held?.watch.stop();
		held = { widths, watch: watchWidths(containers, () => looked++) };
		// One after another: what the first one had, and isn't on screen any more.
		for (const id in drawn) if (!sizes[id]) freePage(id);
		for (const id in sizes) unplugged.get(id)?.sync();
		drawn = sizes;
		pace.start(new Map(pages.map((t) => [t.id, tabs.get(t.id)?.path ?? ''])), what === 'room');
		cancelAnimationFrame(clock);
		clock = requestAnimationFrame(time);
	}
	/** Each page has its pane's size again. Once the panes have their last one: laid out once, not twice. */
	async function letGo() {
		const mine = held;
		session = null;
		clearTimeout(quiet);
		await tick();
		if (held !== mine) return; // pressed again
		cancelAnimationFrame(clock);
		held?.watch.stop();
		held = null;
		for (const id of new Set([...Object.keys(drawn ?? {}), ...unplugged.keys()])) freePage(id);
		drawn = null;
		soften([]);
	}
	onDestroy(() => {
		clearTimeout(quiet);
		if (held) void letGo();
	});

	/** Where each page's box was in the window when it began. */
	type Sides = { left: number; right: number };
	const started = new Map<string, Sides>();
	const inWindow = (box: Placed, [left] = [origin.left]): Sides => ({ left: box.left + left!, right: box.left + left! + box.width });
	/** The edge of each page that has an earlier size, where it's cut or stops short; kept while it fades out. */
	let soft = $state.raw<Record<string, Soft>>({});
	function soften(waiting: string[]) {
		const late = resize === 'clip' || resize === 'live' ? [] : waiting;
		if (!late.length && !Object.values(soft).some((s) => s.on)) return;
		const next: Record<string, Soft> = {};
		for (const id in soft) {
			const page = pageOf(id);
			if (!page) continue;
			next[id] = { ...soft[id]!, on: false };
			// Back at the size it has: nowhere else than its pane.
			if (!late.includes(id)) page.style.translate = '';
		}
		for (const id of late) {
			const page = pageOf(id);
			const [box, size, from] = [last.get(id), drawn?.[id], started.get(id)];
			if (!page || !box || !size || !from) continue;
			const edge = softSide(from, inWindow(box), size, box);
			// The side that stays where it is in the window keeps what's along it there: the line goes over the page.
			const away = edge.side === 'bottom' || (edge.side === 'left') === panes.rtl ? 0 : panes.rtl ? size.width - box.width : box.width - size.width;
			page.style.translate = away ? `${away}px` : '';
			next[id] = { ...edge, on: true, color: soft[id]?.on ? soft[id]!.color : backgroundOf(page) };
		}
		soft = next;
	}
	/** Its container: as wide as its page, or as it was when nothing in the page would see it. */
	function containerOf(t: RetainedTab | ServerTab): string {
		const width = (drawn?.[t.id] ?? placeOf(t))?.width;
		if (width === undefined) return '';
		void looked;
		const was = drawn ? held?.widths.get(t.id) : undefined;
		if (was === undefined) return `width:${width}px`;
		const seen = held!.watch.seen(t.id);
		const next = !seen || crosses(was, width, seen) ? width : was;
		held!.widths.set(t.id, next);
		return `width:${next}px`;
	}
	/** Something of a pane's page pressed or reached with the keyboard: it's the pane in focus, before the page hears of it. */
	const entered = (id: string) => {
		const pane = paneShowing(id);
		if (pane && pane.id !== panes.focusedId) tabs.focus(pane.id, { keyboard: false });
	};

	/** The boundary being dragged. */
	let resizing = $state<string | null>(null);
	/** Over the window meanwhile: its cursor, and no frame in a page keeps the pointer. A rule for every
	 *  element would have their styles computed again, at the press and at the release. */
	const shield = typeof document === 'undefined' ? undefined! : document.createElement('div');
	const boundary = (split: PaneSplit, index: number) => `${split.id}:${index}`;

	// A split's boundary. Its size comes from the press and the pointer's distance from it, not from
	// the last move: past the minimum and back, it stays under the pointer.
	function splitter(node: HTMLElement, params: { split: PaneSplit; index: number }) {
		let p = params;
		let start: { a: number; origin: number; length: number; flip: number; delta: number } | null = null;
		// What the panes on each side need, nested ones included.
		const min = (length: number) => panes.minShares(p.split, p.index, minPaneSize, gaps(), length);
		// One size a frame, from where the pointer is then: several moves can come before it's drawn.
		let delta = 0;
		let frame = 0;
		const follow = () => {
			cancelAnimationFrame(frame); // called before it, at the release
			frame = 0;
			if (!start) return;
			const length = lengthOf(p.split);
			if (!length) return;
			// The window resized meanwhile: on from where the boundary is now, at the new size.
			if (length !== start.length) {
				start.a = p.split.sizes[p.index]! - start.delta / length;
				start.length = length;
			}
			start.delta = delta * start.flip;
			panes.resizeTo(p.split.id, p.index, start.a + start.delta / length, min(length));
		};
		const stop = () => {
			cancelAnimationFrame(frame);
			frame = 0;
			start = null;
			resizing = null;
			if (session === 'line') void letGo();
			shield.remove();
			document.documentElement.removeAttribute('data-sd-pane-resizing');
		};
		const off = pointerDrag(node, {
			onStart() {
				const row = p.split.direction === 'row';
				const a = p.split.sizes[p.index]!;
				start = { a, origin: a, length: lengthOf(p.split), flip: row && getComputedStyle(node).direction === 'rtl' ? -1 : 1, delta: 0 };
				delta = 0;
				resizing = boundary(p.split, p.index);
				document.documentElement.setAttribute('data-sd-pane-resizing', p.split.direction);
				shield.style.cssText = `position:fixed;inset:0;z-index:2147483647;cursor:${row ? 'col' : 'row'}-resize`;
				document.body.append(shield);
				// Now, not at the first move: it reads the stylesheets.
				clearTimeout(quiet);
				if (tabs.retains) hold('line', undefined, row);
			},
			onMove({ deltaX, deltaY }) {
				delta = p.split.direction === 'row' ? deltaX : deltaY;
				frame ||= requestAnimationFrame(follow);
			},
			onEnd({ deltaX, deltaY }) {
				// Where it's let go: a move can still wait to be drawn, and the release can be further than the last one.
				const end = p.split.direction === 'row' ? deltaX : deltaY;
				if (frame || end !== delta) {
					delta = end;
					follow();
				}
				stop();
				// The press took the keyboard to the window's page: back to the pane in focus.
				tabs.focus(panes.focusedId);
			},
			onCancel() {
				const was = start;
				stop();
				// Where it was, within what the window allows now.
				if (was) panes.resizeTo(p.split.id, p.index, was.origin, min(lengthOf(p.split)));
				tabs.focus(panes.focusedId);
			},
		});
		const key = (e: KeyboardEvent) => {
			const row = p.split.direction === 'row';
			const flip = row && getComputedStyle(node).direction === 'rtl' ? -1 : 1;
			const length = lengthOf(p.split);
			const share = p.split.sizes[p.index]!;
			const pair = share + p.split.sizes[p.index + 1]!;
			const to =
				e.key === (row ? 'ArrowRight' : 'ArrowDown') ? share + (24 * flip) / length
				: e.key === (row ? 'ArrowLeft' : 'ArrowUp') ? share - (24 * flip) / length
				: e.key === 'Home' ? 0
				: e.key === 'End' ? pair
				: null;
			// What a double click on it does.
			if (e.key === 'Enter') {
				e.preventDefault();
				panes.resetBoundary(p.split.id, p.index);
				return fit();
			}
			if (to === null || !length) return;
			e.preventDefault();
			panes.resizeTo(p.split.id, p.index, to, min(length));
		};
		const twice = (e: MouseEvent) => {
			e.preventDefault();
			panes.resetBoundary(p.split.id, p.index);
			fit();
		};
		node.addEventListener('keydown', key);
		node.addEventListener('dblclick', twice);
		return {
			update: (next: { split: PaneSplit; index: number }) => void (p = next),
			destroy() {
				off();
				node.removeEventListener('keydown', key);
				node.removeEventListener('dblclick', twice);
			},
		};
	}

	/** The drop zone drawn in a pane, where its view made room. */
	const zoneIn = (pane: PaneLeaf) => {
		const d = panes.drop;
		if (d?.kind === 'center' && d.pane === pane.id) return 'center';
		if (d?.kind === 'side' && d.pane === pane.id) return d.zone;
		return null;
	};
	const rootZone = $derived(panes.drop?.kind === 'root' ? panes.drop.zone : null);
</script>

{#snippet node(n: PaneNode)}
	{#if n.type === 'pane'}
		{@const e = edges.get(n.id)}
		<!-- A press in a pane's bar puts it in focus; a press in its view says so natively (viewFocused). -->
		<div
			role="group"
			aria-labelledby={n.active ? `${tabs.id}-tab-${n.active}` : undefined}
			data-sd-pane={n.id}
			data-focused={n.id === panes.focusedId || undefined}
			data-top={e?.top || undefined}
			data-right={e?.right || undefined}
			data-bottom={e?.bottom || undefined}
			data-left={e?.left || undefined}
			onpointerdowncapture={(e) => {
				if (n.id === panes.focusedId) return;
				// A press on a tab may be a drag: the keyboard stays in the page until it's let go.
				tabs.focus(n.id, { keyboard: !(e.target instanceof Element && e.target.closest('[role=tab]')) });
			}}
		>
			<TabBar {...bar} pane={n} {tab} />
			<!-- Until the tab's own view is drawn, the window can render its destination here. -->
			<div
				id={`${tabs.id}-pane-body-${n.id}`}
				role="tabpanel"
				aria-labelledby={n.active ? `${tabs.id}-tab-${n.active}` : undefined}
				data-sd-pane-body
				use:observeBody
			>
				{#if loading(n)?.visible}
					<div data-sd-pane-loading><Skeleton pending={loading(n)} {embedded} /></div>
				{/if}
				{#if zoneIn(n)}<div data-sd-pane-drop={zoneIn(n)} aria-hidden="true"></div>{/if}
			</div>
		</div>
	{:else}
		<div data-sd-split={n.direction} data-sd-split-id={n.id}>
			{#each n.children as child, i (child.id)}
				{#if i > 0}
					<!-- svelte-ignore a11y_no_noninteractive_tabindex a11y_no_noninteractive_element_interactions -->
					<div
						role="separator"
						tabindex="0"
						aria-orientation={n.direction === 'row' ? 'vertical' : 'horizontal'}
						aria-label={resizeLabel}
						aria-valuenow={Math.round(n.sizes[i - 1]! * 100)}
						aria-valuemin={0}
						aria-valuemax={Math.round((n.sizes[i - 1]! + n.sizes[i]!) * 100)}
						aria-controls={`${tabs.id}-pane-${n.children[i - 1]!.id} ${tabs.id}-pane-${child.id}`}
						data-sd-splitter={n.direction}
						data-desktop-no-drag
						data-dragging={resizing === boundary(n, i - 1) || undefined}
						use:splitter={{ split: n, index: i - 1 }}
					></div>
				{/if}
				<div id={`${tabs.id}-pane-${child.id}`} data-sd-pane-slot style:flex-grow={n.sizes[i]}>{@render node(child)}</div>
			{/each}
		</div>
	{/if}
{/snippet}

<div data-sd-panes={tabs.id} data-retain={tabs.retains || undefined} data-server={(tabs.retains && !tabs.retained) || undefined} class={className} use:observe>
	{@render node(panes.root)}
	{#if rootZone}<div data-sd-pane-drop={rootZone} data-sd-pane-drop-root aria-hidden="true"></div>{/if}
	{#if tabs.retains && page}
		{#each tabs.retained?.pages ?? [SERVER_TAB] as t (t)}
			<!-- What a page positions (fixed, z-index) stays in its pane; what it queries (@container) is its pane. -->
			<!-- svelte-ignore a11y_no_static_element_interactions -->
			<div data-sd-pane-container style={containerOf(t)} hidden={!t.shown} onpointerdowncapture={() => entered(t.id)} onfocusincapture={() => entered(t.id)}>
				<div data-sd-pane-layer style={styleOf(t)}>
					<RetainedPage tab={t} id={`${tabs.id}-panel-${t.id}`} aria-labelledby={`${tabs.id}-tab-${t.id}`} data-sd-pane-page>{@render page()}</RetainedPage>
					{#if soft[t.id]}
						{@const edge = soft[t.id]!}
						<div data-sd-pane-edge={edge.side} data-on={edge.on || undefined} data-look={resize} aria-hidden="true" style:--sd-gap={`${edge.gap}px`} style:--sd-behind={edge.color}><i></i><i></i></div>
					{/if}
				</div>
			</div>
		{/each}
		{#if tabs.swipe}<SwipeOverlay swipe={tabs.swipe} children={swipe} />{/if}
	{/if}
	{#each tabs.items as t (t.id)}
		{@const pane = panes.paneOf(t.id)}
		{#if pane && tabs.isIsolated(t)}
			<div
				hidden
				data-sd-tabview
				use:isolatedView={{
					tabs,
					tab: t,
					active: pane.active === t.id,
					shown: pane.shown === t.id && !loading(pane)?.visible,
					skeletons,
					suspended: tabs.suspended.has(t.id),
					box: () => boxOf(pane.id),
					grab: () => {
						// Beside another pane; its top is under its own bar.
						const e = edges.get(pane.id);
						return e ? { top: 0, right: e.right ? 0 : GRAB, bottom: e.bottom ? 0 : GRAB, left: e.left ? 0 : GRAB } : null;
					},
					revision: `${panes.revision} ${JSON.stringify(panes.drop)} ${webviewStore.zoom}`,
				}}
			></div>
		{/if}
	{/each}
</div>

<style>
	/* Layout only, at zero specificity: the app's classes win. */
	:where([data-sd-panes]) {
		position: relative;
		display: flex;
		width: 100%;
		height: 100%;
		min-width: 0;
		min-height: 0;
	}
	:where([data-sd-panes] > [data-sd-pane], [data-sd-panes] > [data-sd-split]) {
		flex: 1 1 0;
		min-width: 0;
		min-height: 0;
	}
	:where([data-sd-split]) {
		display: flex;
		width: 100%;
		height: 100%;
		min-width: 0;
		min-height: 0;
	}
	:where([data-sd-split='column']) {
		flex-direction: column;
	}
	:where([data-sd-pane-slot]) {
		flex: 1 1 0;
		min-width: 0;
		min-height: 0;
		display: flex;
	}
	:where([data-sd-pane]) {
		display: flex;
		flex-direction: column;
		flex: 1 1 0;
		min-width: 0;
		min-height: 0;
	}
	:where([data-sd-pane] > [data-sd-tabbar]) {
		flex: none;
	}
	:where([data-sd-pane-body]) {
		position: relative;
		flex: 1 1 0;
		min-height: 0;
	}
	/* `retain`: nothing of a page's z-index goes over the layout's popovers. */
	:where([data-sd-panes][data-retain]) {
		isolation: isolate;
	}
	/* Around the page's box, only for its width: that doesn't change with each pixel of a drag. */
	:where([data-sd-pane-container]) {
		position: absolute;
		inset: 0;
		z-index: 1;
		container: kitop-pane / inline-size;
	}
	:where([data-sd-pane-container][style*='width']) {
		inset: 0 auto auto 0;
		height: 0;
	}
	:where([data-sd-pane-layer]) {
		position: absolute;
		inset: 0;
		contain: layout paint;
		isolation: isolate;
	}
	:where([data-sd-pane-layer][style*='left']) {
		inset: auto;
	}
	/* As the server draws it, nothing measured: one pane, its page under its bar. */
	:where([data-sd-panes][data-server]) {
		flex-direction: column;
	}
	:where([data-sd-panes][data-server] > [data-sd-pane]) {
		flex: none;
	}
	:where([data-sd-panes][data-server]) > [data-sd-pane-container] {
		position: relative;
		flex: 1 1 0;
		min-height: 0;
	}
	[data-sd-pane-container][hidden] {
		display: none;
	}
	:global(:where([data-sd-pane-page])) {
		height: 100%;
		overflow: auto;
	}
	/* The edge of a page that hasn't the size of its pane yet: where it's cut, or where it stops short. */
	[data-sd-pane-edge] {
		--size: var(--sd-pane-edge, 84px);
		/* Past the page, where there's room: a blur isn't cut short. */
		--past: min(var(--sd-gap), 24px);
		position: absolute;
		z-index: 2147483647;
		pointer-events: none;
		opacity: 0;
		visibility: hidden;
		transition: opacity 220ms ease-out, visibility 0s 220ms;
	}
	[data-sd-pane-edge][data-on] {
		opacity: 1;
		visibility: visible;
		transition: none;
		animation: sd-pane-edge 120ms ease-out;
	}
	@keyframes sd-pane-edge {
		from {
			opacity: 0;
		}
	}
	[data-sd-pane-edge='left'],
	[data-sd-pane-edge='right'] {
		top: 0;
		bottom: 0;
		width: calc(var(--size) + var(--past));
	}
	[data-sd-pane-edge='right'] {
		--to: right;
		right: calc(var(--sd-gap) - var(--past));
	}
	[data-sd-pane-edge='left'] {
		--to: left;
		left: calc(var(--sd-gap) - var(--past));
	}
	[data-sd-pane-edge='bottom'] {
		--to: bottom;
		left: 0;
		right: 0;
		height: calc(var(--size) + var(--past));
		bottom: calc(var(--sd-gap) - var(--past));
	}
	[data-sd-pane-edge] > i {
		position: absolute;
		inset: 0;
	}
	[data-look='fade'] > i:first-child {
		background: linear-gradient(to var(--to), transparent, var(--sd-pane-fade, var(--sd-behind)) var(--size));
	}
	/* Two of them: little at first, more at the edge. */
	[data-look='blur'] > i:first-child {
		-webkit-backdrop-filter: blur(3px);
		backdrop-filter: blur(3px);
		-webkit-mask-image: linear-gradient(to var(--to), transparent, #000 40%);
		mask-image: linear-gradient(to var(--to), transparent, #000 40%);
	}
	[data-look='blur'] > i:last-child {
		-webkit-backdrop-filter: blur(9px);
		backdrop-filter: blur(9px);
		-webkit-mask-image: linear-gradient(to var(--to), transparent 26%, #000 83%);
		mask-image: linear-gradient(to var(--to), transparent 26%, #000 83%);
	}
	@media (prefers-reduced-motion: reduce) {
		[data-sd-pane-edge],
		[data-sd-pane-edge][data-on] {
			transition: none;
			animation: none;
		}
	}
	/* A frame in a page would keep the pointer of a drag. */
	:global([data-sd-pane-dragging]) [data-sd-pane-layer] {
		pointer-events: none;
	}
	:where([data-retain]) :where([data-sd-pane-drop], [data-sd-splitter]) {
		z-index: 2;
	}
	:where([data-sd-pane-loading]) {
		position: absolute;
		inset: 0;
		overflow: hidden;
	}
	/* A boundary. The room to grab it is the gap itself: the panes' views take everything else, and
	   nothing of the page's can reach over them. A line down its middle shows it. */
	:where([data-sd-splitter]) {
		position: relative;
		flex: none;
		touch-action: none;
		outline: none;
		/* A selection doesn't start here. */
		user-select: none;
		-webkit-user-select: none;
	}
	:where([data-sd-splitter='row']) {
		width: var(--sd-pane-gap, 6px);
		cursor: col-resize;
	}
	:where([data-sd-splitter='column']) {
		height: var(--sd-pane-gap, 6px);
		cursor: row-resize;
	}
	:where([data-sd-splitter])::before {
		/* More to grab than the gap: a thin gap stays usable. Over the bars, and over the views where they
		   leave it to the page (GRAB, macOS). */
		content: '';
		position: absolute;
		inset: -4px;
		z-index: 1;
	}
	:where([data-sd-splitter])::after {
		content: '';
		position: absolute;
		border-radius: 1px;
		background: var(--sd-pane-splitter, transparent);
		transition: background-color 120ms;
	}
	:where([data-sd-splitter='row'])::after {
		inset: 8px auto 8px 50%;
		width: 2px;
		margin-left: -1px;
	}
	:where([data-sd-splitter='column'])::after {
		inset: 50% 8px auto 8px;
		height: 2px;
		margin-top: -1px;
	}
	:where([data-sd-splitter]:hover, [data-sd-splitter]:focus-visible)::after {
		background: var(--sd-pane-splitter-hover, color-mix(in srgb, Highlight 50%, transparent));
	}
	/* The line can be see-through or thin against the app's colors: the system's ring says it has the keyboard. */
	:where([data-sd-splitter]:focus-visible) {
		outline: auto;
		outline-offset: -1px;
	}
	:where([data-sd-splitter][data-dragging])::after {
		background: var(--sd-pane-splitter-active, Highlight);
	}
	@media (prefers-reduced-motion: reduce) {
		:where([data-sd-splitter])::after {
			transition: none;
		}
	}
	:global(:where([data-sd-pane-dragging])),
	:global(:where([data-sd-pane-dragging] *)) {
		cursor: grabbing !important;
		user-select: none;
		-webkit-user-select: none;
	}
	/* Where a dragged tab will land: the room its view left. */
	:where([data-sd-pane-drop]) {
		position: absolute;
		pointer-events: none;
		background: var(--sd-pane-drop, color-mix(in srgb, Highlight 30%, transparent));
		border-radius: 4px;
	}
	:where([data-sd-pane-drop='center']) {
		inset: 0;
	}
	:where([data-sd-pane-drop='left']) {
		inset: 0 50% 0 0;
	}
	:where([data-sd-pane-drop='right']) {
		inset: 0 0 0 50%;
	}
	:where([data-sd-pane-drop='top']) {
		inset: 0 0 50% 0;
	}
	:where([data-sd-pane-drop='bottom']) {
		inset: 50% 0 0 0;
	}
	:where([data-sd-pane-drop-root][data-sd-pane-drop='left']) {
		inset: 0 75% 0 0;
	}
	:where([data-sd-pane-drop-root][data-sd-pane-drop='right']) {
		inset: 0 0 0 75%;
	}
	:where([data-sd-pane-drop-root][data-sd-pane-drop='bottom']) {
		inset: 75% 0 0 0;
	}
</style>
