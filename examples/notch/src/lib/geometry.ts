// The island's shape: the notch's size when closed, wider and taller when open, with the notch's
// concave fillets where it meets the top edge of the screen. All in CSS pixels (points).

export const FILLET = 8;
/** How much wider and how much lower than the notch the open island reaches. */
export const GROW_WIDTH = 300;
export const DROP = 64;
/** Room around the open island for its shadow and for the spring's overshoot. */
export const MARGIN = 28;

export type Notch = { width: number; height: number };

/** The window that holds the island at its largest: it never moves or resizes. */
export function windowSize(notch: Notch) {
	return { width: notch.width + 2 * FILLET + GROW_WIDTH + 2 * MARGIN, height: notch.height + DROP + MARGIN };
}

/** The island at `p`: 0 closed (exactly the notch), 1 open; above 1 while a spring overshoots. */
export function island(notch: Notch, p: number) {
	const width = notch.width + GROW_WIDTH * p;
	const height = Math.max(0, notch.height + DROP * p);
	// The bottom corners round more as it opens, as the hardware's do at its size.
	const radius = Math.min(height / 2, 10 + 14 * Math.max(0, p));
	return { width, height, radius };
}

/** The SVG path of the island, centered on `cx`, hanging from y = 0. */
export function islandPath(cx: number, width: number, height: number, radius: number): string {
	if (height <= 0) return '';
	const f = Math.min(FILLET, height);
	const r = Math.min(radius, height - f, width / 2);
	const x0 = cx - width / 2;
	const x1 = cx + width / 2;
	return [
		`M ${x0 - f} 0`,
		`Q ${x0} 0 ${x0} ${f}`, // concave fillet into the left side
		`L ${x0} ${height - r}`,
		`Q ${x0} ${height} ${x0 + r} ${height}`,
		`L ${x1 - r} ${height}`,
		`Q ${x1} ${height} ${x1} ${height - r}`,
		`L ${x1} ${f}`,
		`Q ${x1} 0 ${x1 + f} 0`, // and out of the right side
		'Z'
	].join(' ');
}
