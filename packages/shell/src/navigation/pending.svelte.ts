import { getContext, setContext, type Component, type Snippet } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import type { SkeletonOptions, SkeletonProps } from '../navigation.ts';

export type Loader = () => Promise<{ default: Component<SkeletonProps> }>;
/** The same frame around the page in its WebView and around its placeholder in the window. */
export type Embedded = Snippet<[{ page: Snippet; target?: SkeletonProps }]>;
type Settings = Required<SkeletonOptions> & {
	loaders: Map<string, Loader>;
	resolve: (url: URL) => Promise<SkeletonProps | null>;
};
type Place = { route: { id: string | null }; params: Record<string, unknown> | null } | null | undefined;
type Visible = { component: Component<SkeletonProps>; props: SkeletonProps };

/** From a page to itself: only the query or the hash changes, or nothing. It stays on screen while its data is
 *  read again, with its focus, its open menu and its scroll. Params are compared as SvelteKit does. */
export function samePage(from: Place, to: Place): boolean {
	if (!from?.route.id || from.route.id !== to?.route.id) return false;
	const [a, b] = [from.params ?? {}, to.params ?? {}];
	return Object.keys({ ...a, ...b }).every((name) => a[name] === b[name]);
}

/** One page or one native view. Resolving a route, loading its code and waiting out the delay
 *  can all finish after a different destination has taken over. Only this request may draw. */
export class Pending {
	visible = $state.raw<Visible | null>(null);
	#request?: object;
	#timer?: ReturnType<typeof setTimeout>;
	#until = 0;
	#release?: () => void;
	readonly #settings: Settings;

	constructor(settings: Settings) {
		this.#settings = settings;
	}

	start(target: SkeletonProps | URL) {
		this.cancel();
		const request = (this.#request = {});
		const { loaders, delay, minDuration, resolve } = this.#settings;
		const due = performance.now() + delay;
		const load = async () => {
			const props = target instanceof URL ? await resolve(target) : target;
			if (this.#request !== request || !props) return;
			const loader = loaders.get(props.route.id);
			if (!loader) return;
			const { default: component } = await loader();
			if (this.#request !== request) return;
			this.#timer = setTimeout(() => {
				this.visible = { component, props };
				this.#until = performance.now() + minDuration;
			}, Math.max(0, due - performance.now()));
		};
		void load().catch((error) => {
			if (this.#request === request) this.failed(error);
		});
	}

	failed(error: unknown) {
		this.cancel();
		console.warn('[kitop] Could not show the route skeleton', error);
	}

	/** Fast destinations never wait for the import or the delay. A native view keeps its
	 *  placeholder until the platform has actually brought it to the front. */
	finish(keepUntilShown = false) {
		if (!this.#request) return;
		this.#request = undefined;
		clearTimeout(this.#timer);
		const remaining = this.#until - performance.now();
		if (remaining <= 0) {
			if (!keepUntilShown) this.cancel();
			return;
		}
		return new Promise<void>((done) => {
			this.#release = done;
			this.#timer = setTimeout(() => {
				if (!keepUntilShown) this.cancel();
				else done();
			}, remaining);
		});
	}

	cancel() {
		this.#request = undefined;
		clearTimeout(this.#timer);
		this.#release?.();
		this.#release = undefined;
		this.#until = 0;
		this.visible = null;
	}
}

// A window may have several independent views loading at once. Keep them local to this
// Svelte root (including in embedded apps), separate from the page's router.
export class ViewSkeletons extends SvelteMap<string, Pending> {
	readonly page: Pending;
	/** What's on screen isn't the page of the tab that navigates: the tab before's, or a view over it. */
	covered = () => false;
	readonly #settings: Settings;
	constructor(settings: Settings) {
		super();
		this.#settings = settings;
		this.page = new Pending(settings);
	}
	create(id: string) {
		const pending = new Pending(this.#settings);
		this.set(id, pending);
		return pending;
	}
}

const key = Symbol.for('kitop.skeletons');
export const provideSkeletons = (views: ViewSkeletons) => setContext(key, views);
export const viewSkeletons = () => getContext<ViewSkeletons | undefined>(key);
