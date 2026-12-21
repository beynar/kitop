import { onNavigate } from '$app/navigation';
import { match } from '$app/paths';
import { navigating } from '$app/state';
import type { SkeletonOptions } from '../navigation.ts';
import { provideSkeletons, ViewSkeletons, type Loader } from './pending.svelte.ts';

/** Called once by SvelteKit's root in the browser, before it renders any layouts. */
export function installSkeletons(timing: Required<SkeletonOptions>, routes: [string[], Loader][]) {
	const loaders = new Map<string, Loader>();
	for (const [ids, load] of routes) for (const id of ids) loaders.set(id, load);
	const settings = {
		...timing,
		loaders,
		async resolve(url: URL) {
			const target = await match(url);
			return target && { route: { id: target.id }, params: target.params, url };
		},
	};
	const { page } = provideSkeletons(new ViewSkeletons(settings));
	// Kit sets navigating only after beforeNavigate accepted. The same applies to links, goto
	// and traversals, without treating preloads as navigations.
	$effect(() => {
		const to = navigating.to;
		if (navigating.willUnload || !to?.route.id || !to.params || !loaders.has(to.route.id)) {
			page.cancel();
			return;
		}
		page.start({ route: { id: to.route.id }, params: to.params, url: to.url });
		return () => page.cancel();
	});
	// Uncover the page before Kit commits it and restores scroll and focus.
	onNavigate(() => page.finish());
	return page;
}
