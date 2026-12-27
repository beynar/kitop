<!-- A page with a lot to lose, for `retain` (tests/retain.test.ts): what's typed, scrolled, opened, counted. -->
<script lang="ts">
	import { getContext, onDestroy, onMount } from 'svelte';
	import { applyAction, enhance } from '$app/forms';
	import { afterNavigate, beforeNavigate, goto, onNavigate, pushState } from '$app/navigation';
	import { page, page as again } from '$app/state';
	import { useTab } from 'kitop/tabs';
	import { beat, pathInModule } from '#lib/kept.svelte';
	import Address from '#lib/Address.svelte';

	let { data, params, form } = $props();
	const tab = useTab();
	const greet = getContext<() => string>('greeting');
	let count = $state(0);
	let keys = $state(0);
	let navigations = $state(0);
	let closed = $state(0);
	let dialog: HTMLDialogElement;

	const seen = (globalThis as { __kept?: any }).__kept ??= { mounted: [], destroyed: [], beats: [], shown: [], navigations: [], cancel: '' };
	onMount(() => void seen.mounted.push(params.id));
	onDestroy(() => typeof window === 'undefined' || seen.destroyed.push(params.id));
	const said = (what: string, type: string) => void seen.navigations.push(`${params.id} ${what} ${type}`);
	beforeNavigate((n) => (said('before', n.type), seen.cancel === params.id && n.cancel()));
	onNavigate((n) => (said('on', n.type), seen.hold?.shift()));
	afterNavigate((n) => (navigations++, said('after', n.type)));
	$effect(() => void (beat.count, seen.beats.push(params.id)));
	$effect(() => void seen.shown.push(`${params.id} ${tab.shown} ${tab.focused}`));
	const toBody = (node: HTMLElement) => {
		document.body.appendChild(node);
		return () => node.remove();
	};
</script>

<svelte:head>
	<title>Kept {params.id}</title>
	{@html `<style data-kept="${params.id}">.kept-${params.id} { color: rgb(1, 2, 3); }</style>`}
</svelte:head>
<svelte:window onkeydown={(e) => e.key === 'k' && keys++} onbeforeunload={(e) => seen.unsaved === params.id && e.preventDefault()} />

<article class="kept">
	<h1>{data.id}</h1>
	<p class="state">{page.url.pathname}{page.url.search} {page.params.id} {params.id} {again.data.id} {page.route.id} {page.form?.to ?? '-'} {form?.sent ?? '-'} {page.state.note ?? '-'}</p>
	<p class="address"><Address /></p>
	<p class="module">{pathInModule()}</p>
	<p class="greeting">{greet()}</p>
	<p>loaded <b class="loads">{data.loads}</b>, <b class="navigations">{navigations}</b> navigations, <b class="keys">{keys}</b> keys, <b class="tab">{tab.shown} {tab.focused}</b>, dialog closed <b class="closed">{closed}</b>, <b class="going">{tab.navigating.type ?? '-'}</b></p>
	<button class="count" onclick={() => count++}>{count}</button>
	<label for="field">Field</label> <input id="field" class="text" />
	<div class="box"><div>Tall</div></div>
	<a class="next" href="/kept/{params.id}-next">Next</a>
	<a class="cards" href="/cards/{params.id}" data-sveltekit-preload-data="tap">Cards</a>
	<button class="late" onclick={async () => { await new Promise((r) => setTimeout(r, 400)); await goto(`/kept/${params.id}-late`); }}>Later</button>
	<button class="reload" onclick={() => tab.reload()}>Reload</button>
	<button class="note" onclick={() => pushState('', { note: 'noted' })}>Note</button>
	<button class="open" onclick={() => dialog.showModal()}>Dialog</button>
	<dialog bind:this={dialog} onclose={() => closed++}><button autofocus>In the dialog</button></dialog>
	<form class="sent" method="POST" use:enhance><input name="text" value="from {params.id}" /><button class="send">Send</button></form>
	<form class="own" method="POST" use:enhance={() => ({ result }) => applyAction(result)}><button>Send</button></form>
	<div class="fixed">fixed</div>
	<div class="tall"></div>
	<!-- Inside: Svelte removes a page from its first root element to its last, which have to stay in place. -->
	<div class="moved moved-{params.id}" {@attach toBody}><a href="/kept/{params.id}-moved">In the body</a></div>
</article>

<style>
	.box { height: 60px; overflow: auto; }
	.box div { height: 900px; }
	.fixed { position: fixed; right: 0; bottom: 0; }
	.tall { height: 1500px; }
	.moved { position: fixed; bottom: 0; left: 220px; }
	@container kitop-pane (max-width: 450px) {
		h1 { font-size: 11px; }
	}
</style>
