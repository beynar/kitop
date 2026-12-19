<script lang="ts">
	import { onMount } from 'svelte';
	import StatusItem from '@kitop/shell/platform/StatusItem.svelte';
	import { windowSize } from '#lib/geometry.ts';

	// The main page stays hidden (window: false). It makes the island's window over the notch and owns
	// the menu bar icon. That window is anchored to the notch: kitop keeps it centered there, also when
	// the displays change. It can't be seen: it's transparent, lets every click through, and closed, the
	// island is the notch's own size, under the notch. Its page draws all the motion. It stays ordered
	// in: a web view shown again has to paint again, which would cost the opening its first frames.
	onMount(async () => {
		const displays = await host.screen.getAllDisplays();
		const display = displays.find((d) => d.notch) ?? displays.find((d) => d.isPrimary) ?? displays[0]!;
		// Without a notch: a shape that drops from the top edge, 200 points wide, from nothing.
		const notch = display.notch ?? { width: 200, height: 0 };
		await host.windows.create({
			label: 'island',
			path: `/island?notchWidth=${notch.width}&notchHeight=${notch.height}`,
			...windowSize(notch),
			anchor: 'notch', // over the menu bar too: alwaysOnTop 'statusBar' comes with it
			decorations: false,
			transparent: true,
			resizable: false,
			movable: false,
			focusable: false,
			focus: false,
			type: 'panel',
			hasShadow: false, // the page draws its own
			ignoresMouseEvents: true, // clicks go through to what's behind
			visibleOnAllWorkspaces: true, // on every Space
			displayFrameRate: true // 120 Hz on a ProMotion display, not 60
		});
	});
</script>

<StatusItem
	icon="waveform"
	tooltip="Notch (⌃⌥N)"
	items={[{ label: 'Listen', onClick: () => host.broadcast('island', 'toggle') }, 'separator', { label: 'Quit Notch', role: 'quit' }]}
/>
