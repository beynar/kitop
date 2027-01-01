// Dragging a link onto the tabs: a place in a bar, a side of a pane, its middle. A native drag, the
// browser's own for a link, so it goes on working as one: a page can have places of its own that take it
// (a list it reorders, a folder, a field), and it can leave the window. The pages have to be in this one
// (`retain`, or one page under the bar): over a tab's own web view, that view's page hears the drag.
//
// Who has a link under the pointer: the bars, always the tabs'; over a page, what takes it there, told by
// its `dragover` prevented once it has come up to the panes, or by being a place to type; the tabs else.
import { dropAt, followDrag, placeInBar, showDrop, whenStopped } from './panes-drag.ts';
import type { TabGroup } from './tabs.svelte.ts';
import type { PaneDrop } from './panes.svelte.ts';

/** Which links open in a tab where they're dropped: `true`, those ⌘-click opens in a tab (the app's own
 *  addresses, no `download`); false, none; a function, what it returns for a link: what `api.open()` takes,
 *  or null. It's asked as the link is pressed or dragged. */
export type DragLinks = boolean | ((link: HTMLAnchorElement) => string | null | undefined);

/** The link a drag is about: not one that says it isn't dragged, text selected in it, nor something in it
 *  that's dragged for itself. */
function linkOf(e: MouseEvent): HTMLAnchorElement | null {
	const from = e.target instanceof Element ? e.target : null;
	const link = from?.closest('a[href]');
	if (!from || !(link instanceof HTMLAnchorElement) || !link.draggable) return null;
	const own = from.closest('[draggable="true"]');
	if (own && own !== link && link.contains(own)) return null;
	return selectedAt(link, e.clientX, e.clientY) ? null : link;
}

/** Whether a press at a point is on text selected in a link: the text is what's dragged then. */
function selectedAt(link: HTMLAnchorElement, x: number, y: number): boolean {
	const selection = getSelection();
	if (!selection?.rangeCount || selection.isCollapsed || !selection.containsNode(link, true)) return false;
	const style = getComputedStyle(link);
	if ((style.userSelect || style.webkitUserSelect) === 'none') return false;
	// What's selected in it alone: the whole page may be.
	const range = selection.getRangeAt(0).cloneRange();
	if (!link.contains(range.startContainer)) range.setStart(link, 0);
	if (!link.contains(range.endContainer)) range.setEnd(link, link.childNodes.length);
	return [...range.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
}

function targetOf(tabs: TabGroup<any>, link: HTMLAnchorElement): string | null {
	const rule = tabs.options.dragLinks ?? true;
	if (typeof rule === 'function') return rule(link) || null;
	return rule && link.origin === location.origin && !link.hasAttribute('download') ? link.pathname + link.search + link.hash : null;
}

/** What a link is called: its first line, a row's first cell. */
function nameOf(link: HTMLAnchorElement): string {
	const line = link.innerText.split(/[\n\t]/).find((l) => l.trim());
	return (link.getAttribute('aria-label') || line || link.querySelector('img')?.alt || link.title || link.pathname).trim();
}

/** Under the pointer, the link's name as a tab, rather than its address. Gone once the system has its picture. */
function drawImage(data: DataTransfer, link: HTMLAnchorElement): void {
	const box = document.createElement('div');
	// See-through on the sides the pointer is on, so what's under it stays in sight.
	box.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;border:solid transparent;border-width:10px 0 0 14px';
	const label = document.createElement('div');
	label.setAttribute('data-sd-link-drag', '');
	label.textContent = nameOf(link);
	box.append(label);
	document.body.append(box);
	data.setDragImage(box, 0, 0);
	requestAnimationFrame(() => box.remove());
}

/** A link being pressed. Under 40 px (WebKit's own measure for a link) it isn't dragged yet: a hand that
 *  clicks moves a little. The engines start the drag sooner, and forget the click: let go on the link, it's
 *  followed all the same. */
interface Press {
	link: HTMLAnchorElement;
	/** Draggable by the page itself: it hears all of the drag, and a click is what it makes of it. */
	own: boolean;
	/** Whether it isn't dragged yet. */
	near(e: MouseEvent): boolean;
	/** What's clicked if it's let go there: as for any click, what holds both where it was pressed and where it's let go. */
	clicked(e: MouseEvent): Element | null;
	/** Follows it if it's let go as a click, for a page that refused the drag. */
	wait(): () => void;
	undo(): void;
}
const NEAR = 40;
/** Let go sooner than this (ms), what's under the pointer may not have had the time to say it takes the drag:
 *  the system ends it with no drop. */
const QUICK = 300;
/** What's under the pointer says whether it takes the drag in this time (ms), or not at all: WebKitGTK says
 *  nothing more until the pointer moves. */
const SAYS = 100;
const DRAGGED = '-webkit-user-drag';

// The mouse's events, here and below: after a drag, WebKit has no `pointerdown` for the next press.
function pressOn(link: HTMLAnchorElement, e: MouseEvent): Press {
	const { target, clientX, clientY } = e;
	// A key held, and it's another kind of click: left to the system.
	const key = e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
	const auto = getComputedStyle(link).getPropertyValue(DRAGGED) === 'auto';
	const own = key || !auto || link.getAttribute('draggable') === 'true';
	// Whatever picture it's given, WebKit draws a link's address, unless it's an element to drag.
	const made = auto && !key && !('chrome' in window);
	const styled = link.hasAttribute('style');
	const before = [link.style.getPropertyValue(DRAGGED), link.style.getPropertyPriority(DRAGGED)] as const;
	if (made) link.style.setProperty(DRAGGED, 'element');
	const press: Press = {
		link,
		own,
		near: (e) => Math.max(Math.abs(e.clientX - clientX), Math.abs(e.clientY - clientY)) < NEAR,
		clicked(e) {
			const over = press.near(e) ? document.elementFromPoint(e.clientX, e.clientY) : null;
			if (!over || !link.contains(over)) return null;
			let at = link.contains(target as Node) ? (target as Element) : link;
			while (!at.contains(over)) at = at.parentElement!;
			return at;
		},
		wait() {
			const waiting = new AbortController();
			const over = () => waiting.abort();
			const on = { capture: true, signal: waiting.signal };
			window.addEventListener('mousemove', (e) => void (press.near(e) || over()), on);
			window.addEventListener(
				'mouseup',
				(e) => {
					over();
					const clicked = press.clicked(e);
					// Chromium still has its own click for it, right after.
					let made = false;
					const heard = () => void (made = true);
					addEventListener('click', heard, true);
					setTimeout(() => {
						removeEventListener('click', heard, true);
						if (!made) click(clicked, e);
					});
				},
				on,
			);
			for (const type of ['mousedown', 'blur']) window.addEventListener(type, over, on);
			return over;
		},
		undo() {
			if (!made) return;
			if (before[0]) link.style.setProperty(DRAGGED, ...before);
			else link.style.removeProperty(DRAGGED);
			if (!styled && !link.getAttribute('style')) link.removeAttribute('style');
		},
	};
	return press;
}
const click = (on: Element | null, { clientX, clientY, screenX, screenY, metaKey, ctrlKey, shiftKey, altKey }: MouseEvent) =>
	void on?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window, detail: 1, clientX, clientY, screenX, screenY, metaKey, ctrlKey, shiftKey, altKey }));

/** A place to type: a link let go there is its text. In a component's shadow root too. */
const takesText = (e: DragEvent, target = e.composedPath()[0]): boolean =>
	(target instanceof HTMLElement && target.isContentEditable) ||
	(target instanceof HTMLTextAreaElement && !target.readOnly && !target.disabled) ||
	(target instanceof HTMLInputElement && !target.readOnly && !target.disabled && !/^(button|checkbox|color|file|image|radio|range|reset|submit)$/.test(target.type));

/** What the drop is, for its source: one it allows, or the system refuses the drop; never a move if it has a
 *  say, as it could then take the link out of its page. */
const effectOf = (allowed: DataTransfer['effectAllowed']) =>
	allowed === 'uninitialized' ? 'move' : ((['link', 'copy', 'move'] as const).find((effect) => allowed === 'all' || allowed.toLowerCase().includes(effect)) ?? 'none');

/** A link of another page (a tab in its own web view, another window) let go where nothing takes it: refused, or
 *  WebKitGTK loads it in place of this page. */
export function keepPage(): () => void {
	let mine = false; // one of this page's: it never leaves it
	const heard = new AbortController();
	const on = (type: string, fn: (e: DragEvent) => void, capture = false) => addEventListener(type as 'drag', fn, { capture, signal: heard.signal });
	on('dragstart', (e) => void ((mine = true), setTimeout(() => (mine &&= !e.defaultPrevented))), true);
	// A link taken out of the page while it's dragged has no `dragend`: the pointer is heard again.
	for (const type of ['dragend', 'mousedown']) on(type, () => void (mine = false), true);
	on('pointermove', (e) => void (mine &&= !!e.buttons), true);
	for (const type of ['dragenter', 'dragover'])
		on(type, (e) => {
			const { dataTransfer: data } = e;
			if (mine || e.defaultPrevented || !data?.types.includes('text/uri-list') || data.types.includes('Files') || takesText(e)) return;
			e.preventDefault();
			data.dropEffect = 'none';
		});
	return () => heard.abort();
}

/** The links of this page, dragged onto the group's tabs. */
export function linkDrag(tabs: TabGroup<any>): () => void {
	let stop: (() => void) | undefined;
	const areaOf = () => document.querySelector(`[data-sd-panes="${tabs.id}"]`) ?? document.querySelector('[data-sd-tabbar]');

	function start(e: DragEvent, drawn: boolean, press?: Press): void {
		stop?.(); // one whose end wasn't heard
		// Not a drag, for the page: the click is still to come.
		if (e.defaultPrevented) return void (stop = press?.own ? undefined : press?.wait());
		const link = linkOf(e);
		const area = areaOf();
		const to = link && area && targetOf(tabs, link);
		if (!to || !e.dataTransfer) return;
		if (!drawn) drawImage(e.dataTransfer, link);
		const effect = effectOf(e.dataTransfer.effectAllowed);

		const rtl = getComputedStyle(area!).direction === 'rtl';
		/** What's under the pointer has the link for itself: as its `dragover` says, which comes after the
		 *  `dragenter`, and that one isn't always prevented by what takes it. */
		let taken = false;
		let said = false;
		const place = (x: number, y: number): PaneDrop | null => {
			if (!tabs.panes) return { kind: 'bar', pane: '', ...placeInBar(area!, x, rtl, tabs.items.filter((t) => t.pinned).length) };
			const drop = dropAt(tabs, null, x, y);
			return taken && drop?.kind !== 'bar' ? null : drop;
		};
		const show = (drop: PaneDrop | null) => {
			if (tabs.panes) showDrop(tabs.panes, drop);
			else tabs.barDrop = drop?.kind === 'bar' ? drop : null;
		};
		let shown: PaneDrop | null = null;
		const followed = followDrag(tabs, (x, y) => show((shown = place(x, y))));
		let waiting: ReturnType<typeof setTimeout> | undefined;
		const clear = () => {
			clearTimeout(waiting);
			followed.stop();
			show((shown = null));
		};

		const heard = new AbortController();
		const on = (target: EventTarget, type: string, fn: (e: DragEvent) => void, capture = false) => target.addEventListener(type, fn as EventListener, { capture, signal: heard.signal });
		stop = () => {
			stop = undefined;
			heard.abort();
			clear();
		};

		const accept = (e: DragEvent) => {
			e.preventDefault();
			if (e.dataTransfer) e.dataTransfer.dropEffect = effect;
		};
		let last: Event | undefined;
		let anyway = false;
		const enter = (e: DragEvent) => {
			if (e === last) return;
			last = e;
			said = false;
			taken = e.defaultPrevented || takesText(e);
			const { clientX: x, clientY: y } = e;
			const at = place(x, y);
			if (at) accept(e);
			clearTimeout(waiting);
			if (at && at.kind !== 'bar') waiting = setTimeout(() => followed.move(x, y), SAYS);
			else followed.move(x, y);
		};
		const over = (e: DragEvent) => {
			if (e === last) return;
			last = e;
			said = true;
			clearTimeout(waiting);
			taken = e.defaultPrevented || takesText(e);
			followed.move(e.clientX, e.clientY);
			if (shown) accept(e);
		};
		const drop = (e: DragEvent) => {
			if (e === last) return;
			last = e;
			// As its `dragover` said, or if it had no time to, what this one says: not a library that prevents every
			// drop, taken or not, before any place of the page hears it.
			if (!said) taken ||= e.defaultPrevented && !anyway;
			const at = place(e.clientX, e.clientY);
			stop?.();
			if (!at) return;
			e.preventDefault();
			tabs.open(to, tabs.panes ? { at, reuse: false } : { index: (at as { index: number }).index, reuse: false });
		};
		// Where the pointer was last said to be: leaving that one is leaving the page, for another window, a
		// frame or a web view.
		let entered: EventTarget | null = null;
		let at: MouseEvent = e;
		const since = performance.now();
		for (const [type, fn] of [['dragenter', enter], ['dragover', over], ['drop', drop]] as const) {
			on(area!, type, fn);
			on(
				window,
				type,
				(e) => {
					// WebKitGTK's first one, which is nowhere.
					if (type === 'dragenter' && !e.clientX && !e.clientY) return void (last = e);
					entered = e.target;
					anyway = e.defaultPrevented;
					if (press?.near(e)) {
						at = last = e;
						if (press.own) return void (type === 'drop' && stop?.());
						// No one hears of it.
						e.stopImmediatePropagation();
						const clicked = press.clicked(e);
						if (clicked) accept(e);
						if (type === 'drop') (stop?.(), click(clicked, e));
						return;
					}
					press = undefined;
					if (e.target instanceof Node && area!.contains(e.target)) return whenStopped(e, () => heard.signal.aborted || fn(e));
					if (type === 'drop') stop?.();
					else clear();
				},
				true,
			);
		}
		on(window, 'dragleave', (e) => void (e.target === entered && clear()), true);
		on(
			window,
			'dragend',
			(e) => {
				stop?.();
				// A quick click, which the system had no drop for. WebKit doesn't say where it's let go (its `clientX`
				// is right, or 0): it's where it was last heard, if it was.
				if (!press || press.own || performance.now() - since > QUICK) return;
				if ('chrome' in window) at = e;
				else if (!entered || (e.clientX && Math.abs(e.clientX - at.clientX) >= NEAR)) return;
				click(press.clicked(at), at);
			},
			true,
		);
		// A link taken out of the page while it's dragged has no `dragend`: the pointer is heard again.
		on(window, 'mousedown', () => stop?.(), true);
		on(window, 'pointermove', (e) => void (e.buttons === 0 && stop?.()), true);
	}

	let pressed: Press | undefined;
	const release = () => {
		pressed?.undo();
		pressed = undefined;
	};
	const press = (e: MouseEvent) => {
		release();
		const link = e.button ? null : linkOf(e);
		if (link && areaOf() && targetOf(tabs, link)) pressed = pressOn(link, e);
	};

	// After everything the page does of it: whether it's a drag at all, and has an image.
	const starting = (e: DragEvent) => {
		const data = e.dataTransfer;
		let drawn = false;
		if (data)
			data.setDragImage = (...image) => {
				drawn = true;
				DataTransfer.prototype.setDragImage.apply(data, image);
			};
		const begin = () => {
			removeEventListener('dragstart', begin);
			if (e === begun) return;
			begun = e;
			if (data) delete (data as Partial<DataTransfer>).setDragImage;
			start(e, drawn, pressed && e.target === pressed.link ? pressed : undefined);
			release();
		};
		whenStopped(e, begin);
		addEventListener('dragstart', begin);
	};
	let begun: DragEvent | undefined;
	addEventListener('dragstart', starting, true);
	addEventListener('mousedown', press, true);
	addEventListener('mouseup', release, true);
	return () => {
		removeEventListener('dragstart', starting, true);
		removeEventListener('mousedown', press, true);
		removeEventListener('mouseup', release, true);
		release();
		stop?.();
	};
}
