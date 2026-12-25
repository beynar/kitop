import { callPlatform } from './bus';

type Rect = { x: number; y: number; width: number; height: number };

/** Where a window goes back to: its place, if the user can still take hold of it there (enough of its
 *  top is on a screen), else the nearest screen — its monitor was unplugged, or is smaller now. */
export function onScreen(b: Rect, areas: Rect[]): Rect {
	const overlap = (from: number, size: number, start: number, length: number) => Math.min(from + size, start + length) - Math.max(from, start);
	if (!areas.length || areas.some((a) => overlap(b.x, b.width, a.x, a.width) >= Math.min(64, b.width) && overlap(b.y, 32, a.y, a.height) >= 16)) return b;
	const away = (a: Rect) => Math.hypot(b.x + b.width / 2 - a.x - a.width / 2, b.y + b.height / 2 - a.y - a.height / 2);
	const area = areas.reduce((best, a) => (away(a) < away(best) ? a : best));
	const width = Math.min(b.width, area.width);
	const height = Math.min(b.height, area.height);
	const within = (at: number, size: number, start: number, length: number) => Math.round(Math.max(start, Math.min(at, start + length - size)));
	return { x: within(b.x, width, area.x, area.width), y: within(b.y, height, area.y, area.height), width, height };
}

/** Server code: on the screens there are now, without their menu bar, Dock or taskbar. */
export const onScreenNow = async (b: Rect): Promise<Rect> =>
	onScreen(b, (await callPlatform<{ workArea: Rect }[]>('screen', 'getAllDisplays').catch(() => [])).map((d) => d.workArea));
