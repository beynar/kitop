import { defineConfig } from '@kitop/shell/config';

// A launcher: no Dock icon, no window, an icon in the menu bar, and a search panel on ⌃⌥Space.
export default defineConfig({
	appName: 'Launcher',
	identifier: 'dev.kitop.launcher',
	// macOS: no Dock icon, no app menu. The main page still loads, hidden: it owns the shortcut and the menu bar icon.
	trayOnly: true,
	window: false,
	quitOnLastWindowClosed: false,
	// What the pages call, and nothing else.
	bridge: { allow: ['popover.*', 'shortcuts.*', 'tray.*', 'shell.openPath', 'shell.showItemInFolder', 'shell.previewFile'] }
});
