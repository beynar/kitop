// The edge of a page that hasn't the size of its pane yet: which one it is, and what it fades into.

/** What a page that can't keep up shows while it's resized. */
export type PaneResize = 'fade' | 'blur' | 'clip' | 'live';

export interface Soft {
	side: 'left' | 'right' | 'bottom';
	/** From the pane's side to the page's (px): where it stops short. 0 where it's cut. */
	gap: number;
	on: boolean;
	color: string;
}

type Size = { width: number; height: number };
type Sides = { left: number; right: number };

/** The side to soften, `from` and `to` being where the pane was and is in the window: the one that moves. When both
 *  do, the right one, as for a page that starts on the left; and the bottom one when only the height changes. */
export function softSide(from: Sides, to: Sides, page: Size, pane: Size): Pick<Soft, 'side' | 'gap'> {
	const gap = (a: number, b: number) => Math.max(0, a - b);
	if (Math.abs(page.width - pane.width) < 0.5) return { side: 'bottom', gap: gap(pane.height, page.height) };
	const moved = (a: number, b: number) => Math.abs(a - b) > 0.5;
	return { side: moved(from.left, to.left) && !moved(from.right, to.right) ? 'left' : 'right', gap: gap(pane.width, page.width) };
}

/** Whether a colour hides what's behind it. */
const opaque = (color: string) => color !== 'transparent' && !/^(?:rgba|hsla)\(.*,\s*0?(?:\.\d+)?\)$/.test(color) && !/\/\s*(?:0|0?\.\d+|\d\d?(?:\.\d+)?%)\s*\)$/.test(color);

/** What's behind what a page shows: the colour of what fills it, in it or around it. Transparent when nothing does
 *  (a window that shows what's under it): the edge is only cut then. */
export function backgroundOf(page: Element): string {
	const { width, height } = page.getBoundingClientRect();
	let color = '';
	// In it: what's as large as it is, one in the other.
	for (let el: Element | undefined = page, deep = 0; el && deep < 8; deep++) {
		const own = getComputedStyle(el).backgroundColor;
		if (opaque(own)) color = own;
		el = [...el.children].find((child) => {
			const r = child.getBoundingClientRect();
			return r.width >= width - 2 && r.height >= height - 2;
		});
	}
	for (let el = color ? null : page.parentElement; el; el = el.parentElement) {
		const own = getComputedStyle(el).backgroundColor;
		if (opaque(own)) return own;
	}
	return color || 'transparent';
}
