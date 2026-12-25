/**
 * Window-bounds persistence. Pure JS: reads/writes a JSON file under
 * `app.getPath('userData')` (from a page, through the app's server process:
 * app-files.ts) and applies origin + size through
 * `windows.setPosition`/`windows.setSize`.
 *
 * `flags` narrow which aspects are captured (save) or applied (restore);
 * the default is ALL. Snapshots record the flags they were saved with —
 * restore() falls back to them when the caller passes none, so a
 * partial snapshot never applies aspects it didn't capture.
 */
import { screen, windows } from './index';
import { readAppFile, writeAppFile } from './app-files';
import type { WindowBounds, WindowStateName } from './index';

export type WindowStateFlag = 'size' | 'position' | 'maximized' | 'visible' | 'fullscreen';

const ALL_FLAGS: WindowStateFlag[] = ['size', 'position', 'maximized', 'visible', 'fullscreen'];

export interface PersistedWindowState {
	bounds: { x: number; y: number; width: number; height: number };
	/** The page's, without the title bar. */
	contentSize?: { width: number; height: number };
	/** Window state at save time — captured when maximized|fullscreen flagged. */
	state?: WindowStateName;
	/** Visibility at save time — captured when 'visible' flagged. */
	visible?: boolean;
	/** Aspects this snapshot captured; restore() defaults to these. */
	flags?: WindowStateFlag[];
	savedAt: number;
}

const FILE_NAME = 'window-state.json';

/** Where a window goes back to: its place, if the user can still take hold of it there (enough of its
 *  top is on a screen), else the nearest screen — its monitor was unplugged, or is smaller now. */
export function onScreen(b: WindowBounds, areas: WindowBounds[]): WindowBounds {
	const overlap = (from: number, size: number, start: number, length: number) => Math.min(from + size, start + length) - Math.max(from, start);
	if (!areas.length || areas.some((a) => overlap(b.x, b.width, a.x, a.width) >= Math.min(64, b.width) && overlap(b.y, 32, a.y, a.height) >= 16)) return b;
	const away = (a: WindowBounds) => Math.hypot(b.x + b.width / 2 - a.x - a.width / 2, b.y + b.height / 2 - a.y - a.height / 2);
	const area = areas.reduce((best, a) => (away(a) < away(best) ? a : best));
	const width = Math.min(b.width, area.width);
	const height = Math.min(b.height, area.height);
	const within = (at: number, size: number, start: number, length: number) => Math.round(Math.max(start, Math.min(at, start + length - size)));
	return { x: within(b.x, width, area.x, area.width), y: within(b.y, height, area.y, area.height), width, height };
}

/** Puts a window back there. By its page's size: under Linux, a window that doesn't show yet has no title
 *  bar to count in its own. */
export async function putBack(bounds: WindowBounds, content: { width: number; height: number }, windowId?: number): Promise<void> {
	const areas = (await screen.getAllDisplays().catch(() => [])).map((d) => d.workArea); // without the menu bar, the Dock, the taskbar
	const to = onScreen(bounds, areas);
	await windows.setPosition(to.x, to.y, windowId);
	await windows.setSize(content.width + to.width - bounds.width, content.height + to.height - bounds.height, windowId);
}

export const windowState = {
	/** Snapshot the live window state to disk — `flags` picks which aspects. */
	async save(options: { flags?: WindowStateFlag[] } = {}): Promise<PersistedWindowState> {
		const flags = options.flags ?? ALL_FLAGS;
		const { bounds, state } = await windows.getBounds();
		const persisted: PersistedWindowState = { bounds, contentSize: await windows.getSize(), savedAt: Date.now(), flags };
		if (flags.includes('maximized') || flags.includes('fullscreen')) {
			persisted.state = state;
		}
		if (flags.includes('visible')) {
			// No isVisible pull op exists — minimized is the visible-proxy;
			// backends without isMinimized fall back to `true`.
			const min = await windows.isMinimized().catch(() => null);
			persisted.visible = min == null ? true : !(min as { minimized?: boolean }).minimized;
		}
		await writeAppFile('userData', FILE_NAME, JSON.stringify(persisted, null, 2));
		return persisted;
	},

	/** Read the persisted state without applying it. Null when absent/corrupt. */
	async load(): Promise<PersistedWindowState | null> {
		const text = await readAppFile('userData', FILE_NAME);
		if (text === null) return null;
		try {
			const state = JSON.parse(text) as PersistedWindowState;
			// All four fields — restore() applies x/y via setPosition and
			// undefined coordinates would surface as invalid_args mid-restore.
			const b = state?.bounds;
			if (
				typeof b?.x !== 'number' ||
				typeof b?.y !== 'number' ||
				typeof b?.width !== 'number' ||
				typeof b?.height !== 'number'
			) {
				return null;
			}
			return state;
		} catch {
			return null;
		}
	},

	/**
	 * Load the persisted state and apply it — `flags` picks which aspects
	 * (default: the snapshot's own flags, else all). A window whose monitor
	 * is gone comes back on the nearest one.
	 */
	async restore(options: { flags?: WindowStateFlag[] } = {}): Promise<PersistedWindowState | null> {
		const state = await windowState.load();
		if (!state) return null;
		const flags = options.flags ?? state.flags ?? ALL_FLAGS;
		const size = flags.includes('size') && (state.contentSize ?? state.bounds);
		if (flags.includes('position')) {
			const { width, height } = size ? state.bounds : (await windows.getBounds()).bounds;
			await putBack({ ...state.bounds, width, height }, size || (await windows.getSize()));
		} else if (size) {
			await windows.setSize(size.width, size.height);
		}
		if (flags.includes('maximized') && state.state != null) {
			if (state.state === 'maximized') await windows.maximize();
			else await windows.unmaximize();
		}
		if (flags.includes('fullscreen') && state.state != null) {
			await windows.setFullscreen(state.state === 'fullscreen');
		}
		if (flags.includes('visible') && state.visible != null) {
			if (state.visible) await windows.show();
			else await windows.hide();
		}
		return state;
	},
};
