import { defineConfig } from '@kitop/shell/config';

// A view that grows out of the notch while it listens, its waves following the microphone.
export default defineConfig({
	appName: 'Notch',
	identifier: 'dev.kitop.notch',
	// macOS: no Dock icon, no app menu. The main page still loads, hidden: it places the island and owns the menu bar icon.
	trayOnly: true,
	window: false,
	quitOnLastWindowClosed: false,
	permissions: { microphone: 'Show your voice as waves under the notch.' },
	// What the pages call, and nothing else.
	bridge: { allow: ['screen.*', 'window.*', 'shortcuts.*', 'tray.*', 'events.emit'] }
});
