<script lang="ts">
	import Popover from '@kitop/shell/platform/Popover.svelte';
	import StatusItem from '@kitop/shell/platform/StatusItem.svelte';

	let open = $state(false);
</script>

<!-- The main page stays hidden (window: false). It owns, for the app's lifetime, the search panel
     on its global shortcut and the menu bar icon. -->
<Popover
	id="search"
	route="/search"
	style="panel"
	position="center"
	shortcut="Ctrl+Alt+Space"
	width={680}
	animate={{
		// In: a quick spring from a little smaller, anchored at its top edge, as it fades in.
		show: { spring: { stiffness: 420, damping: 32 }, opacity: 0, scale: 0.96, origin: 'top' },
		// Out: a short fade as it shrinks a hair.
		hide: { duration: 110, easing: 'easeIn', opacity: 0, scale: 0.98 }
	}}
	bind:open
/>

<StatusItem
	icon="magnifyingglass"
	tooltip="Launcher (⌃⌥Space)"
	items={[{ label: 'Search Files…', onClick: () => (open = true) }, 'separator', { label: 'Quit Launcher', role: 'quit' }]}
/>
