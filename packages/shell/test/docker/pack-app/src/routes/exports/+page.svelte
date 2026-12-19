<script lang="ts">
	// Every entry a page can use, imported from the installed package: statically, so that server
	// rendering and the page both have to load them. Copied in a new project by test/docker/pack.sh.
	import * as client from 'kitop/client';
	import * as native from 'kitop/native';
	import * as tabs from 'kitop/tabs';
	import WindowTabs from 'kitop/tabs/WindowTabs.svelte';
	import * as platform from 'kitop/platform';
	import * as stores from 'kitop/stores';
	import MenuBar from 'kitop/platform/MenuBar.svelte';
	import StatusItem from 'kitop/platform/StatusItem.svelte';
	import Popover from 'kitop/platform/Popover.svelte';
	import PopoverContent from 'kitop/platform/PopoverContent.svelte';
	import * as windowState from 'kitop/platform/window-state';
	import * as store from 'kitop/platform/store';
	import * as ai from 'kitop/ai';
	import * as aiSdk from 'kitop/ai-sdk';
	// Reached by a deep path: what matters is that it imports its dependency from inside
	// node_modules, which Vite doesn't prebundle. It has to work as it comes, in the browser.
	import { tabDrop } from '../../../node_modules/kitop/src/tabs/drag.ts';
	import { onMount } from 'svelte';

	const entries = [client, native, tabs, WindowTabs, platform, stores, MenuBar, StatusItem, Popover, PopoverContent, windowState, store, ai, aiSdk];
	let hydrated = $state(false);
	let target: HTMLElement;
	onMount(() => {
		hydrated = true;
		return tabDrop(target, { tabs: {} as never, indicate() {} }).destroy;
	});
</script>

<p id="entries" data-hydrated={hydrated}>{entries.filter(Boolean).length}</p>
<div id="drop" bind:this={target}></div>
