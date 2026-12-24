// Back and forward by hand, with `history: 'tab'`: the two-finger swipe (macOS) and the side buttons of a
// mouse, for the tab under the pointer. The system tells the gesture (native/platform_swipe.mm); whether it
// is one for a tab is decided here, from what's under the pointer.
import { callPlatform, onPlatform, platformReady, reducesMotion } from '../platform/bus';
import { tabOf } from './retained/leaks.ts';

export type Direction = 'back' | 'forward';

/** What the `swipe` snippet gets. */
export interface SwipeRender {
	/** The tab's id. */
	tab: string;
	direction: Direction;
	/** 0 to 1. At 1, letting go goes there. Canceled, it comes back to 0. */
	progress: number;
	/** Where the pointer is, in pixels from the left and the top of what the snippet is rendered in. */
	x: number;
	y: number;
}

export class Swipe implements SwipeRender {
	progress = $state(0);
	x = $state(0);
	y = $state(0);
	readonly tab: string;
	readonly direction: Direction;
	/** The page it's over. */
	readonly panel: Element;
	/** The pointer in the window: it stays there, the fingers are on the trackpad. */
	readonly pointer: { x: number; y: number };
	constructor(tab: string, direction: Direction, panel: Element, pointer: { x: number; y: number }) {
		this.tab = tab;
		this.direction = direction;
		this.panel = panel;
		this.pointer = pointer;
		this.place();
	}
	/** Measures the part of the page in the window, and the pointer in it. `across`, `down`: the scale it's drawn at. */
	place(across = 1, down = 1): { left: number; top: number; width: number; height: number } {
		const page = this.panel.getBoundingClientRect();
		const left = Math.max(page.left, 0);
		const top = Math.max(page.top, 0);
		this.x = (this.pointer.x - left) / across;
		this.y = (this.pointer.y - top) / down;
		return { left, top, width: Math.max(Math.min(page.right, innerWidth) - left, 0) / across, height: Math.max(Math.min(page.bottom, innerHeight) - top, 0) / down };
	}
}

/** What it needs of the tab group. */
interface Host {
	readonly id: string;
	readonly activeId: string | null;
	swipe: Swipe | null;
	canGoBack(id: string): boolean;
	canGoForward(id: string): boolean;
	back(id: string): boolean;
	forward(id: string): boolean;
	readonly panes: { pane(id: string): { active: string | null } | undefined } | null;
}

type SwipeEvent = { gesture: number; phase: 'began' | 'moved' | 'ended' | 'cancelled'; x: number; y: number; delta: number; time: number };

/** How far sideways it has to go, in points: it starts at 15 (platform_swipe.mm). */
const START = 15;
const DISTANCE = 150;
/** A quick one counts for where it was going: this much further on, from this far. */
const AHEAD = 120;
const QUICK = 40;

/** Of 1: how much of the way it went. */
export const progressOf = (delta: number): number => Math.max(0, Math.min((Math.abs(delta) - START) / (DISTANCE - START), 1));

/** Whether letting go goes there: far enough, or quick enough to have been. `moves`: the last ones, `delta` positive its way. */
export function goes(moves: { delta: number; time: number }[], now: number): boolean {
	const last = moves.at(-1);
	if (!last || last.delta <= 0) return false;
	if (last.delta >= DISTANCE) return true;
	const first = moves.find((m) => now - m.time <= 80);
	if (!first || first.time === last.time || last.delta < QUICK) return false;
	return last.delta + ((last.delta - first.delta) / (last.time - first.time)) * AHEAD >= DISTANCE;
}

const parentOf = (el: Element): Element | null => el.assignedSlot ?? el.parentElement ?? ((el.getRootNode() as ShadowRoot).host || null);

/** The element there, in a web component too. */
function deepest(root: Document | ShadowRoot, x: number, y: number): Element | null {
	const el = root.elementFromPoint(x, y);
	if (el?.shadowRoot && el.shadowRoot !== root) return deepest(el.shadowRoot, x, y) ?? el;
	return el;
}

const within = (el: Element | null, panel: Element): boolean => {
	while (el && el !== panel) el = parentOf(el);
	return !!el;
};

/** Whether what's under the pointer has the gesture for itself: it can scroll that way, or its styles say so
 *  (`overscroll-behavior-x`, up to the tab's page: kitop sets it on the document). */
export function takes(el: Element | null, delta: number, panel: Element): boolean {
	let inPage = true;
	for (; el; el = parentOf(el)) {
		const { overflowX, overscrollBehaviorX, direction } = getComputedStyle(el);
		if (inPage && overscrollBehaviorX !== 'auto' && overscrollBehaviorX !== '') return true;
		if (el === panel) inPage = false;
		const room = el.scrollWidth - el.clientWidth;
		const scrolls = /auto|scroll/.test(overflowX) || el.matches('input, textarea') || (el === el.ownerDocument.scrollingElement && overflowX === 'visible');
		if (room <= 1 || !scrolls) continue;
		const left = direction === 'rtl' ? room + el.scrollLeft : el.scrollLeft;
		if (delta > 0 ? left > 1 : left < room - 1) return true;
	}
	return false;
}

/** What's under the pointer, and in the frames there, from the outermost: `null` in one of another site's, which
 *  may scroll, nobody knows. */
function under(x: number, y: number, from: Document = document): (Element | null)[] {
	const el = deepest(from, x, y);
	if (el?.localName !== 'iframe') return [el];
	const inside = (el as HTMLIFrameElement).contentDocument;
	if (!inside) return [el, null];
	const box = el.getBoundingClientRect();
	return [el, ...under(x - box.left - el.clientLeft, y - box.top - el.clientTop, inside)];
}

/** Follows both, for the tabs of `host`, until called back. */
export function watchGestures(host: Host): () => void {
	const step = (tab: string, direction: Direction) => (direction === 'back' ? host.back(tab) : host.forward(tab));
	const can = (tab: string, direction: Direction) => (direction === 'back' ? host.canGoBack(tab) : host.canGoForward(tab));

	/** The page under it when it began, and which ways a swipe can go from there. */
	let over: { tab: string; panel: Element; back: boolean; forward: boolean } | null = null;
	let moves: { delta: number; time: number }[] = [];
	/** The scroll as the page hears it: it can keep it for itself (`preventDefault()`), as seen once it's been told. */
	let wheels: WheelEvent[] = [];
	const wheel = (e: WheelEvent) => void wheels.push(e);
	const kept = () => {
		const prevented = wheels.some((e) => e.defaultPrevented);
		wheels = prevented ? wheels.filter((e) => e.defaultPrevented).slice(0, 1) : [];
		return prevented;
	};
	/** Where it's heard: the window, and the frames under the pointer. First of all: a page may stop it there. */
	let heard: Window[] = [];
	const hear = (windows: Window[]) => {
		for (const w of heard.splice(0)) {
			try {
				w.removeEventListener('wheel', wheel, true);
			} catch {} // a frame, gone to another site since
		}
		heard = windows;
		for (const w of heard) w.addEventListener('wheel', wheel, { passive: true, capture: true });
	};
	let frame = 0;

	const drop = () => {
		cancelAnimationFrame(frame);
		hear([]);
		over = null;
		host.swipe = null;
	};
	/** Back to nothing, from where it was let go. */
	const retreat = () => {
		const { swipe } = host;
		hear([]);
		over = null;
		if (!swipe) return;
		if (reducesMotion()) return drop();
		const from = swipe.progress;
		const start = performance.now();
		const next = (now: number) => {
			const left = 1 - Math.min(Math.max(now - start, 0) / 180, 1);
			swipe.progress = from * left * left;
			if (left > 0) frame = requestAnimationFrame(next);
			else if (host.swipe === swipe) host.swipe = null;
		};
		frame = requestAnimationFrame(next);
	};

	const swiped = ({ gesture, phase, x, y, delta, time }: SwipeEvent) => {
		if (phase === 'began') {
			drop();
			wheels = [];
			moves = [];
			const path = under(x, y);
			const el = path[0];
			const tab = tabOf(el);
			const panel = tab?.panel;
			// In its page: not what it moved to <body>, nor under a dialog.
			if (!el || !tab || !panel || !within(el, panel) || el.closest('dialog:modal, [aria-modal="true"]')) return;
			// Looked at now: what scrolls to its end with these fingers doesn't make it a swipe.
			const free = (direction: Direction) => can(tab.id, direction) && !path.some((there) => !there || takes(there, direction === 'back' ? 1 : -1, panel));
			over = { tab: tab.id, panel, back: free('back'), forward: free('forward') };
			if (over.back || over.forward) hear([window, ...path.slice(1).flatMap((there) => there?.ownerDocument.defaultView ?? [])]);
			return;
		}
		if (phase === 'moved') {
			if (!over) return;
			if (kept()) return retreat();
			let { swipe } = host;
			if (!swipe) {
				const direction = delta > 0 ? 'back' : 'forward';
				if (!over[direction]) return drop();
				host.swipe = swipe = new Swipe(over.tab, direction, over.panel, { x, y });
				void callPlatform('webview', 'claimSwipe', { gesture }).catch(() => {});
			}
			const along = swipe.direction === 'back' ? delta : -delta;
			moves = [...moves.slice(-15), { delta: along, time }];
			swipe.progress = progressOf(Math.max(along, 0));
			return;
		}
		const { swipe } = host;
		if (!over || !swipe) return hear([]);
		if (phase === 'cancelled' || kept() || !goes(moves, time) || !can(swipe.tab, swipe.direction)) return retreat();
		drop();
		step(swipe.tab, swipe.direction);
	};

	/** The pane under the pointer, its bar included; elsewhere, the tab in focus. */
	const tabAt = (x: number, y: number): string => {
		const el = document.elementFromPoint(x, y);
		const pane = el?.closest('[data-sd-pane]')?.getAttribute('data-sd-pane');
		return tabOf(el)?.id ?? (pane && host.panes?.pane(pane)?.active) ?? host.activeId ?? '';
	};
	const pressed = ({ direction, x, y, viewId }: { direction: Direction; x: number; y: number; viewId?: string }) =>
		void step(viewId ? viewId.slice(host.id.length + 1) : tabAt(x, y), direction);
	// Windows: the page hears these buttons, and the web view would go through the window's own history.
	const mouse = (e: MouseEvent) => {
		if (e.button !== 3 && e.button !== 4) return;
		e.preventDefault();
		if (e.type === 'mouseup') pressed({ direction: e.button === 3 ? 'back' : 'forward', x: e.clientX, y: e.clientY });
	};

	for (const type of ['mousedown', 'mouseup'] as const) addEventListener(type, mouse);
	const offs = [onPlatform<SwipeEvent>('swipe', swiped), onPlatform<Parameters<typeof pressed>[0]>('mouseNavigate', pressed)];
	const asked = (enabled: boolean) => {
		if (platformReady() && /Mac/.test(navigator.platform)) void callPlatform('webview', 'setNavigationGestures', { enabled, views: `${host.id}-` }).catch(() => {});
	};
	asked(true);
	return () => {
		drop();
		asked(false);
		for (const type of ['mousedown', 'mouseup'] as const) removeEventListener(type, mouse);
		for (const off of offs) off();
	};
}

