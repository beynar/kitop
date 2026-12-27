// Everything `retain` (<WindowTabs retain>) needs of SvelteKit and Svelte that isn't public, in one
// place: the edits to SvelteKit's client made while it's built. A tab that keeps its page has a router
// of its own, SvelteKit's, made from the same source: client.js holds one router in its module's
// variables; here its body becomes a function, called once per tab. The window's own router stays as it
// is, and has the state of the tab in focus: for the layout, nothing changes.
//
// `retainProblem` reads the installed SvelteKit and makes every edit ahead: one that doesn't find what it
// expects turns `retain` off for the build, said once, and the tabs navigate as they do without it
// (`import.meta.env.KITOP_RETAIN`). kit-contract.test.ts does the same with the newest SvelteKit.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import MagicString, { type SourceMap } from "magic-string";
import { parse } from "svelte/compiler";

type Edited = { code: string; map: SourceMap };
type Node = { type: string; start: number; end: number; [key: string]: any };

/** The router of one tab: SvelteKit's client.js, under another id. */
export const ROUTER_QUERY = "kitop-tab";
const KIT = "[\\\\/]@sveltejs[\\\\/]kit[\\\\/]src[\\\\/]runtime[\\\\/]";
const file = (path: string, query = "(?:\\?v=[^&]+)?") => new RegExp(`${KIT}${path.replaceAll("/", "[\\\\/]").replaceAll(".", "\\.")}${query}$`);
export const FILES = {
  client: file("client/client.js"),
  router: new RegExp(`${KIT}client[\\\\/]client\\.js\\?(?:.*&)?${ROUTER_QUERY}(?:&|$)`),
  snapshots: file("client/snapshots.js"),
  queries: file("client/remote-functions/cache.svelte.js"),
  remote: file("client/remote-functions/(?:shared.svelte|query-batch.svelte|query/index|query-live/iterator|query-live/instance.svelte).js"),
  state: file("app/state/client.svelte.js"),
  forms: file("app/forms/client.js"),
  root: file("components/root.svelte"),
};

const runtimePath = (name: string) => fileURLToPath(new URL(`./${name}`, import.meta.url)).replaceAll("\\", "/");
const runtime = (name: string) => JSON.stringify(runtimePath(name));

class Unsupported extends Error {}

/** Replaces text that has to be there, and only as many times as it is today. */
function edit(source: MagicString, code: string, from: string, to: string, times = 1) {
  const found = code.split(from).length - 1;
  if (found !== times) throw new Unsupported(`expected ${times} × ${JSON.stringify(from.trim())}, found ${found}`);
  for (let at = code.indexOf(from); at >= 0; at = code.indexOf(from, at + from.length)) source.overwrite(at, at + from.length, to);
}

/** Text this relies on without changing it. */
function expected(code: string, ...texts: string[]) {
  for (const text of texts) if (!code.includes(text)) throw new Unsupported(`no ${JSON.stringify(text)}`);
}

const finish = (source: MagicString, id: string): Edited => ({ code: source.toString(), map: source.generateMap({ source: id, includeContent: true, hires: true }) });

/** A module's top level, read with Svelte's own parser (the app has it, whatever its Vite). */
function moduleBody(code: string, lang = ""): Node[] {
  const open = `<script module${lang}>`;
  const ast = parse(`${open}${code}</script>`, { modern: true }) as unknown as { module: { content: { body: Node[] } } };
  const shift = (node: any) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(shift);
    if (typeof node.start === "number" && !node.shifted) Object.assign(node, { start: node.start - open.length, end: node.end - open.length, shifted: true });
    for (const [key, value] of Object.entries(node)) if (key !== "loc" && typeof value === "object") shift(value);
  };
  shift(ast.module.content.body);
  return ast.module.content.body;
}

/** What the exported functions of the window's router ask first: is this a tab's? */
const ROUTED = ["goto", "_goto", "preloadData", "pushState", "replaceState", "disableScrollHandling", "applyAction", "apply_action_navigation", "is_current_location", "set_nearest_error_page"] as const;
const REFRESHES = ["invalidate", "invalidateAll", "refreshAll"] as const;

/** The window's router: hands over what belongs to a tab, and lets the tabs read and set its state. */
export function mainRouter(source: MagicString, code: string): void {
  const functions = new Map<string, Node>();
  for (const node of moduleBody(code)) {
    const declared = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (declared?.type === "FunctionDeclaration") functions.set(declared.id.name, declared);
  }
  const first = (name: string, text: string) => {
    const fn = functions.get(name);
    if (!fn) throw new Unsupported(`no ${name}() in client.js`);
    source.appendLeft(fn.body.start + 1, text);
  };
  for (const name of ROUTED) first(name, `\n\tconst kitop_tab = globalThis.__desktopTabs?.router('${name}');\n\tif (kitop_tab) return kitop_tab.${name}(...arguments);`);
  for (const name of REFRESHES) first(name, `\n\tif (globalThis.__desktopTabs?.ready) return globalThis.__desktopTabs.refresh('${name}', arguments);`);
  for (const [name, kind] of [["beforeNavigate", "before"], ["onNavigate", "on"], ["afterNavigate", "after"]] as const)
    first(name, `\n\tconst kitop_tab = globalThis.__desktopTabs?.context();\n\tif (kitop_tab) return add_navigation_callback(kitop_tab.callbacks.${kind}, callback);`);
  edit(source, code, "container.addEventListener(", "kitop_container.addEventListener(", 5);
  edit(source, code, "addEventListener('popstate', async (event) => {", "addEventListener('popstate', async (event) => {\n\t\tif (globalThis.__desktopTabs?.popstate(event)) return;");
  source.append(`
const kitop_container = {
	addEventListener: (type, fn, options) => container.addEventListener(type, (event) => (globalThis.__desktopTabs?.event(type, event) ? undefined : fn(event)), options)
};
globalThis.__desktopKit = {
	get app() { return app; },
	get routes() { return routes; },
	get current() { return current; },
	set current(value) { current = value; },
	get props() { return props; },
	// The window's, also when a component of a tab asks: there, page is that tab's.
	get page() { return page[Symbol.for('kitop.window')]; },
	callbacks: { before: before_navigate_callbacks, on: on_navigate_callbacks, after: after_navigate_callbacks },
	caches: { query_responses, prerender_responses, query_map, live_query_map },
	HISTORY_METADATA_KEY, Props, RenderNode, update_page, set_navigation, get_navigation_intent, stringify, parse,
	apply: apply_navigation_result,
	// Away from the tabs' layout: the callbacks were asked already, by the tab's router. Its entries are numbered
	// after any of the tabs'.
	leave: (options) => {
		current_history_index = current_navigation_index = current_reset_index = Date.now();
		is_navigating = true;
		return navigate(options);
	},
	router: () => import('./client.js?${ROUTER_QUERY}')
};
`);
}

/** Names of client.js a tab's router gets from its tab, or from the window's router. */
const TAB_VALUES: Record<string, string> = {
  before_navigate_callbacks: "kitop_tab.callbacks.before",
  on_navigate_callbacks: "kitop_tab.callbacks.on",
  after_navigate_callbacks: "kitop_tab.callbacks.after",
  query_responses: "kitop_main.caches.query_responses",
  prerender_responses: "kitop_main.caches.prerender_responses",
  query_map: "kitop_main.caches.query_map",
  live_query_map: "kitop_main.caches.live_query_map",
  app: "kitop_main.app",
  routes: "kitop_main.routes",
  container: "kitop_tab.container",
  props: "kitop_tab.props",
  default_layout_loader: "kitop_main.app.nodes[0]",
  default_error_loader: "kitop_main.app.nodes[1]",
  hydrated: "true",
  started: "true",
};
/** What a tab's scope has of its own, in place of the page's globals and of SvelteKit's modules. */
export const TAB_SCOPE = [
  "page", "update_page", "set_navigation", "storage", "history", "location", "addEventListener", "scrollTo", "scroll_state", "resolve_url", "restore_scroll", "disable_scroll_handling", "blur_active_element", "reset_focus", "init_transport", "set_match_implementation",
  "init_snapshots", "capture_navigation_snapshot", "current_registrations", "delete_navigation_snapshot", "persist_navigation_snapshots", "restore_navigation_snapshot",
] as const;
/** What the runtime calls on a tab's router. */
const TAB_API = [
  "goto", "_goto", "preloadData", "pushState", "replaceState", "disableScrollHandling", "applyAction", "apply_action_navigation", "is_current_location", "set_nearest_error_page",
  "invalidate", "invalidateAll", "refreshAll", "navigate", "persist_state", "handle_error",
] as const;

/** SvelteKit's client.js as `createRouter(tab, main)`: a router with its state in the call. */
export function tabRouter(code: string, id: string): Edited {
  const source = new MagicString(code);
  const body = moduleBody(code);
  const values = new Set(Object.keys(TAB_VALUES));
  const functions = new Set<string>();
  const imported = new Set<string>();
  let last = 0;
  for (const node of body) {
    if (node.type === "ImportDeclaration") {
      for (const s of node.specifiers) imported.add(s.local.name);
      last = Math.max(last, node.end);
      continue;
    }
    if (node.type === "ExportNamedDeclaration") {
      if (node.declaration) source.remove(node.start, node.declaration.start);
      else source.remove(node.start, node.end);
    } else if (/^Export/.test(node.type)) throw new Unsupported(`client.js has an ${node.type}`);
    const declared = node.type === "ExportNamedDeclaration" ? node.declaration : node;
    if (declared?.type === "FunctionDeclaration") functions.add(declared.id.name);
    if (declared?.type !== "VariableDeclaration") continue;
    for (const d of declared.declarations) {
      const value = TAB_VALUES[d.id.name];
      if (!value) continue;
      values.delete(d.id.name);
      if (d.init) source.overwrite(d.init.start, d.init.end, value);
      else source.appendLeft(d.id.end, ` = ${value}`);
    }
  }
  if (values.size) throw new Unsupported(`no ${[...values].join(", ")} in client.js`);
  if (body.some((n, i) => n.type === "ImportDeclaration" && body.slice(0, i).some((b) => b.type !== "ImportDeclaration"))) throw new Unsupported("client.js has imports after its code");
  const missing = [...TAB_API, "server_fallback", "load_root_error_page", "load_nearest_error_page", "apply_navigation_result", "has_changed", "get_navigation_intent", "load_node", "create_navigation", "restore_snapshot", "_start_router"].filter((name) => !functions.has(name));
  if (missing.length) throw new Unsupported(`no ${missing.join(", ")}() in client.js`);
  // A global needs no import; the others are SvelteKit's, and would be missed under another name.
  const globals = ["history", "location", "addEventListener", "scrollTo"];
  const unknown = TAB_SCOPE.filter((name) => !globals.includes(name) && !imported.has(name));
  if (unknown.length) throw new Unsupported(`client.js doesn't import ${unknown.join(", ")}`);

  const change = (from: string, to: string, times = 1) => edit(source, code, from, to, times);
  // A tab restored or evicted has entries SvelteKit has no line for (vite.ts does the same for the window's).
  // An entry gone to whose page hasn't come has nothing on screen to keep.
  change("history_info[index].scroll = scroll_state();", "if (kitop_here()) (history_info[index] ??= {}).scroll = scroll_state();");
  change("if (props.components.some((c) => c?.snapshot)) {", "if (kitop_here() && props.components.some((c) => c?.snapshot)) {");
  // Where a navigation goes is the tabs' to say: a route outside their layout, one with a tab of its own. A page
  // that sends there has nothing more to wait for.
  change("\taccept();\n\n", "\tif (intent && (await kitop_tab.elsewhere(intent.route, { type, url, reset, replace_state, state, persist_state, event, intent, action_result }))) {\n\t\tif (navigation_token === nav_token) navigation_token = prev_token;\n\t\tif (invalidation_token === nav_token) invalidation_token = prev_invalidation_token;\n\t\tif (redirect_count > 0 && navigation_token === nav_token) {\n\t\t\tis_navigating = false;\n\t\t\tset_navigation(null);\n\t\t}\n\t\tnav.fulfil(undefined);\n\t\treturn;\n\t}\n\n\tif (navigation_token !== nav_token) {\n\t\tnav.reject(new Error('navigation aborted'));\n\t\treturn kitop_tab.superseded(event);\n\t}\n\tif (popped) kitop_tab.answered(event);\n\telse kitop_tab.superseded();\n\taccept();\n\n");
  // Another navigation began while this one looked for its route: it would ask `beforeNavigate`, and take back a
  // traversal, for a place the tab has left.
  change("\tintent ??= await get_navigation_intent(url, false);", "\tintent ??= await get_navigation_intent(url, false);\n\tif (navigation_token !== nav_token) return kitop_tab.superseded(event ?? {});");
  // Back twice while the first page loads: an entry of the page being left isn't one of the page on screen.
  change("navigation_index === current_navigation_index &&", "navigation_index === kitop_rendered &&");
  // Rendered, unless another navigation began while `onNavigate` was at work. A page Back comes to may send
  // elsewhere: its entry goes there with it.
  change("\t\tconst target = popped?.shallow\n", "\t\tif (navigation_token !== nav_token) {\n\t\t\tnav.reject(new Error('navigation aborted'));\n\t\t\treturn;\n\t\t}\n\t\tif (popped && redirect_count) kitop_moved = { historyIndex: current_history_index, navigationIndex: (current_navigation_index = kitop_index()) };\n\t\tif (kitop_reload?.token === nav_token) url = kitop_swap(popped, redirect_count > 0, navigation_result, url);\n\t\tkitop_rendered = current_navigation_index;\n\t\tconst target = popped?.shallow\n");
  // In place of an entry, another page: not the one its neighbours (a fragment, a shallow entry) were on.
  change("navigationIndex: (current_navigation_index += change),", "navigationIndex: (current_navigation_index = replace_state ? kitop_index() : current_navigation_index + 1),");
  // The first page of a tab is one the window waits for, as for any other.
  change("if (started && nav.navigation.type !== 'enter') {", "if (started) {");
  // SvelteKit does it itself from 3.2 on.
  if (!/from:\s*type === 'enter'\s*\? null/.test(code)) change("\t\tfrom: {\n\t\t\tparams: current.params,", "\t\tfrom: type === 'enter' ? null : {\n\t\t\tparams: current.params,");
  // An error is the tab's own: in its layout, under the nearest error page.
  change("async function server_fallback(", "async function kitop_server_fallback(");
  change("async function load_nearest_error_page(", "async function kitop_nearest_error_page(");
  change("async function load_root_error_page(", "async function kitop_root_error_page(");
  // What a navigation rendered: here, or in the window when its layout is no longer the tabs'.
  change("function apply_navigation_result(", "function kitop_apply(");
  change("if (__SVELTEKIT_FORK_PRELOADS__) {", "if (false) {");
  // The layout's load just ran for another tab: this one has its result.
  change("if (force_invalidation) return true;", "if (uses && kitop_tab.fresh(uses)) return false;\n\tif (force_invalidation) return true;");
  // A reload (`reload` below): its page's own loads run again, once what it read with remote queries is here again,
  // and not from the browser's cache. The page on screen isn't left for another: `onNavigate` isn't about it. Hidden
  // meanwhile, it's paused: nothing of it can be replaced until it's back.
  change("const previous = current.branch[i];", "const previous = kitop_previous(i);", 2);
  change("async function load_node(", "async function kitop_load_node(");
  change("await fetcher(data_url.href, {});", "await fetcher(data_url.href, kitop_fresh({}));");
  change("subsequent_fetch(requested, resolved.href, init)", "subsequent_fetch(requested, resolved.href, kitop_fresh(init))");
  change("async function run_on_navigate_callbacks(navigation) {", "async function run_on_navigate_callbacks(navigation) {\n\tif (kitop_reloading()) return kitop_shown(navigation);");
  change("node.universal.load.call(null, load_input)", "kitop_tab.loads(uses, () => node.universal.load.call(null, load_input))", 2);
  change("function* cache_entries(map) {", "function* cache_entries(map) {\n\tif (kitop_tab.quiet) return;");
  // To a fragment: the browser would look for it in the whole document, and make an entry of the window's.
  change("if (!options.replace_state) return;", "if (!options.replace_state) {\n\t\t\t\tevent.preventDefault();\n\t\t\t\treturn kitop_fragment(url);\n\t\t\t}");
  change("a.ownerDocument.getElementById(", "kitop_tab.byId(", 2);
  change("document.querySelectorAll('link')", "[]");

  source.appendLeft(last, `\n\nexport function createRouter(kitop_tab, kitop_main) {\nconst { ${TAB_SCOPE.join(", ")} } = kitop_tab.scope;\n`);
  source.append(`
async function load_nearest_error_page(i, branch, errors) {
	return kitop_tab.within(await kitop_nearest_error_page(i, branch, errors), branch, i);
}
async function load_root_error_page({ error, url, route }) {
	const known = routes.find((r) => r.id === route?.id) ?? current.route;
	const layouts = current.branch.slice(0, kitop_tab.layout + 1);
	const found = await load_nearest_error_page(layouts.length, layouts, known.errors.slice(0, layouts.length));
	return get_navigation_result_from_branch({ url, params: {}, branch: found, error, errors: known.errors, route: null });
}
async function server_fallback(url, route, error, replace_state) {
	// Not a page of the app: a file, an endpoint, for the window as a whole, unless there's nothing there.
	if (error.status !== 404 || !(await kitop_tab.missing(url))) return native_navigation(url, replace_state);
	return load_root_error_page({ error, url, route });
}
function apply_navigation_result(result) {
	const moved = kitop_moved;
	kitop_moved = undefined;
	if (kitop_tab.leaves(result)) return;
	kitop_apply(result);
	kitop_tab.applied(result.state, moved);
}
// The navigation that loads the page again in its place, until it's over or another one begins: what it waits for,
// the last of the layouts it leaves as they are, whether the page on screen is this entry's, whether it was replaced.
let kitop_reload;
function kitop_reloading() {
	return !!kitop_reload && navigation_token === kitop_reload.token;
}
function kitop_previous(i) {
	return kitop_reloading() && i > kitop_reload.kept ? undefined : current.branch[i];
}
async function load_node(options) {
	if (kitop_reloading()) await kitop_reload.renewed;
	return kitop_load_node(options);
}
function kitop_fresh(init) {
	return kitop_reloading() && (!init?.cache || init.cache === 'default') ? { ...init, cache: 'no-cache' } : init;
}
async function kitop_shown(navigation) {
	if (kitop_tab.shown) return;
	set_navigation(null);
	await kitop_tab.awake();
	if (kitop_reloading()) set_navigation(navigation);
}
/** The page made again is about to replace the one on screen: what that one leaves it, as it is by now (\`pushState\`, a
 *  fragment). Its address. */
function kitop_swap(popped, moved, { state, props }, url) {
	const { here } = kitop_reload;
	kitop_reload.swapped = true;
	if (moved) {
		popped.scroll = { x: 0, y: 0 };
		popped.shallow = props.page.shallow = null;
	} else if (here) {
		persist_state();
		popped.scroll = scroll_state();
		popped.shallow = props.page.shallow = page.shallow;
		props.page.state = page.state;
		url = state.url = new URL(page.url);
	}
	kitop_tab.renew(!moved && here);
	return url;
}
// SvelteKit's own handling, for what the browser does by itself in a window.
function kitop_fragment(url) {
	history.pushState(null, '', url);
	kitop_tab.dispatch('hashchange');
	restore_scroll(url, true);
}
// The page on screen, by its entry's navigation index: the entry the tab is at has another while its page is on its way.
let kitop_rendered;
let kitop_moved;
function kitop_here() {
	return kitop_rendered === current_navigation_index;
}
/** No other entry's. */
function kitop_index() {
	return Math.floor(Math.random() * 1e15);
}
{
	const from = kitop_tab.start;
	current = from.current;
	const entry = get_history_metadata();
	current_history_index = entry?.historyIndex ?? Date.now();
	current_navigation_index = kitop_rendered = entry?.navigationIndex ?? current_history_index;
	current_reset_index = entry?.resetIndex ?? current_history_index;
	if (!entry) history.replaceState({ [HISTORY_METADATA_KEY]: { historyIndex: current_history_index, navigationIndex: current_navigation_index, state: stringify({}), persistState: false, resetIndex: current_reset_index } }, '', location.href);
	if (!history_info[current_history_index]) set_history_options(current_history_index, get_history_metadata());
	kitop_tab.snapshots.here = kitop_here;
	_start_router();
}
return {
	${TAB_API.join(", ")},
	get current() { return current; },
	set current(value) { current = value; },
	get metadata() { return get_history_metadata(); },
	get scroll() { return history_info[current_history_index]?.scroll; },
	/** Its page made again (its memory was freed): as when Back comes to it, over the page a shallow entry was on. */
	async return_to(url, options) {
		const entry = get_history_metadata();
		const page_url = entry?.pageUrl && new URL(entry.pageUrl);
		const token = navigation_token;
		const over = page_url && (await get_navigation_intent(url, false));
		if (navigation_token !== token) return; // stopped, or gone elsewhere
		const shallow = page_url ? { params: over?.params ?? null, route: over ? { id: over.route.id } : null, url } : null;
		return navigate({ type: 'popstate', url: page_url || url, popped: { state: entry ? parse(entry.state) : {}, scroll: history_info[current_history_index]?.scroll, delta: 0, shallow }, ...options });
	},
	get reloading() { return kitop_reloading(); },
	/** The last navigation's: another one began when it changed. */
	get token() { return navigation_token; },
	/** Whether its page keeps the user, asked as when a browser reloads it: also while it's on its way elsewhere. */
	held() {
		let held = false;
		const nav = create_navigation(current, undefined, null, 'leave');
		const cancel = () => {
			held = true;
			nav.reject(new Error('navigation cancelled'));
		};
		kitop_tab.callbacks.before.run({ ...nav.navigation, cancel });
		return held;
	},
	/** Its page made again in place of the one on screen, which stays until then. False: it isn't, it went elsewhere. */
	async reload(url, renewed, token) {
		navigation_token = invalidation_token = token;
		const reload = (kitop_reload = { token, renewed, kept: page.error ? -1 : kitop_tab.layout, here: kitop_here(), swapped: false });
		discard_load_cache();
		// \`page\` is only written again when something changed: an error the page had while rendering is one.
		if (page.error) current = { ...current, error: page.error };
		try {
			await this.return_to(url, { type: 'enter', nav_token: token });
		} finally {
			if (kitop_reload === reload) kitop_reload = undefined;
		}
		if (!reload.swapped || navigation_token !== token || is_navigating) return false;
		restore_snapshot(current_navigation_index);
		return true;
	},
	/** The latest layout data, loaded for another tab. */
	adopt(i, node) { current.branch[i] = node; },
	async refresh_later({ all, resources }) {
		if (all) force_invalidation = true;
		resources.forEach(push_invalidated);
		await _invalidate(false);
	},
	stop() { navigation_token = invalidation_token = {}; discard_load_cache(); }
};
}
`);
  return finish(source, id);
}

/** `page` and `navigating`: a tab's, read from its page (a component's setup, its template and effects,
 *  the modules these call), else the window's. */
export function appState(code: string, id: string): Edited {
  const source = new MagicString(code);
  const count = code.split("return internal_page.").length - 1;
  if (count !== 9) throw new Unsupported(`expected 9 getters in $app/state's page, found ${count}`);
  edit(source, code, "return internal_page.", "return (globalThis.__desktopTabs?.context()?.page ?? internal_page).", 9);
  const from = code.indexOf("export const navigating = {");
  const to = code.indexOf("\n};", from);
  if (from < 0 || to < 0) throw new Unsupported("no navigating in $app/state");
  const getters = [...code.slice(from, to).matchAll(/get \w+\(\) \{/g)];
  if (getters.length !== 6) throw new Unsupported(`expected 6 getters in $app/state's navigating, found ${getters.length}`);
  for (const g of getters) source.appendLeft(from + g.index + g[0].length, "\n\t\tconst navigation = kitop_navigation();");
  expected(code, "export const page = {");
  source.append("\nObject.defineProperty(page, Symbol.for('kitop.window'), { value: internal_page });\n");
  source.append("\nconst kitop_navigation = () => {\n\tconst tab = globalThis.__desktopTabs?.context();\n\treturn tab ? tab.navigation : navigation;\n};\n");
  return finish(source, id);
}

/** `snapshot()`: each tab keeps its own, so two tabs of one route don't have the same id twice. */
export function tabSnapshots(code: string, id: string): Edited {
  const source = new MagicString(code);
  edit(source, code, "export function snapshot(options) {", "export function snapshot(options) {\n\tconst kitop_tab = globalThis.__desktopTabs?.context();\n\tconst { snapshot_registrations, navigation_snapshots, get_idle_history_index } = kitop_tab ? kitop_tab.snapshots : kitop_window;");
  expected(code, "const navigation_snapshots = ", "const snapshot_registrations = new Set()", "let get_idle_history_index = ");
  source.append("\nconst kitop_window = { snapshot_registrations, navigation_snapshots, get_idle_history_index: () => get_idle_history_index() };\n");
  return finish(source, id);
}

/** Remote queries: which tab reads each, and how to read it again (`reload`). */
export function tabQueries(code: string, id: string): Edited {
  const source = new MagicString(code);
  expected(code, "ensure_entry = (id, payload, create_resource) => {", "c.resource = create_resource();");
  edit(source, code, "\t\treturn entry;\n", "\t\tentry.kitop ??= { make: create_resource, pages: new WeakMap(), layout: false, loose: !globalThis.__desktopTabs };\n\t\tglobalThis.__desktopTabs?.reads(entry, id, payload);\n\t\treturn entry;\n");
  return finish(source, id);
}

/** Remote functions, by file. A query answered with a redirect sends the tab that reads it there, not the one in focus.
 *  An answer that comes after a later request's is an old one. A live query that stops when the window goes isn't a page
 *  that asks to stay. */
const REMOTE: Record<string, [from: string, to: string][]> = {
  "query/index.js": [
    ["return new QueryProxy(id, arg, async (payload) => {", "return new QueryProxy(id, arg, async (payload) => {\n\t\t\tconst kitop_asker = globalThis.__desktopTabs?.asker;"],
    ["await _goto(result.redirect);", "await (globalThis.__desktopTabs?.redirects(id, [[payload, kitop_asker]]) ?? _goto)(result.redirect);"],
  ],
  "query-batch.svelte.js": [
    ["entry.push({ resolve, reject });", "entry.push({ resolve, reject, kitop_asker: globalThis.__desktopTabs?.asker });"],
    ["await _goto(response.redirect);", "await (globalThis.__desktopTabs?.redirects(id, [...batched].flatMap(([payload, all]) => all.map((one) => [payload, one.kitop_asker]))) ?? _goto)(response.redirect);"],
  ],
  "shared.svelte.js": [
    ["export async function handle_side_channel_response(response) {", "export async function handle_side_channel_response(response, kitop_goto = _goto) {"],
    ["await _goto(response.location);", "await kitop_goto(response.location);"],
    ["export async function remote_request(url, init, refreshes) {", "export async function remote_request(url, init, refreshes) {\n\tconst kitop_asked = ++kitop_requests;"],
    ["refresh(key, entry, data.q[key]);", "if (!entry || kitop_latest(entry, init, kitop_asked)) refresh(key, entry, data.q[key]);"],
  ],
  "query-live/iterator.js": [
    ["handle_side_channel_response(result);", "handle_side_channel_response(result, globalThis.__desktopTabs?.redirects(id, [[payload]]));"],
    ["handle_side_channel_response(node);", "handle_side_channel_response(node, globalThis.__desktopTabs?.redirects(id, [[payload]]));"],
  ],
  "query-live/instance.svelte.js": [["window.addEventListener('beforeunload', this.#on_pagehide);", "EventTarget.prototype.addEventListener.call(window, 'beforeunload', this.#on_pagehide);"]],
};
const LATEST = `
let kitop_requests = 0;
const kitop_answered = new WeakMap();
// Among a query's own: a command's answer is taken as it comes.
function kitop_latest(entry, init, asked) {
	if (init) return true;
	if (kitop_answered.get(entry) > asked) return false;
	kitop_answered.set(entry, asked);
	return true;
}
`;
/** One that changed is left as SvelteKit has it, and `retain` stays on: kit-contract.test.ts looks for that. */
export function tabRemote(code: string, id: string): Edited | undefined {
  const path = id.replaceAll("\\", "/");
  const edits = REMOTE[Object.keys(REMOTE).find((name) => path.replace(/\?.*$/, "").endsWith(`/remote-functions/${name}`)) ?? ""];
  if (!edits) return;
  const source = new MagicString(code);
  try {
    for (const [from, to] of edits) edit(source, code, from, to);
    if (code.includes("function remote_request(")) source.append(LATEST);
  } catch {
    return;
  }
  return finish(source, id);
}

/** `enhance`: its result goes to the router of the tab its form is in, whichever has the focus by then. */
export function tabForms(code: string, id: string): Edited {
  const source = new MagicString(code);
  const names = ["applyAction", "apply_action_navigation", "is_current_location", "refreshAll"];
  if (!names.every((name) => new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from`).test(code))) throw new Unsupported("$app/forms doesn't use the router as it did");
  // Up to 3.6, then from 3.7 on, where `enhance` is an attachment too and both ways end there.
  const start = ["export function enhance(form_element, submit = noop) {", "function enhance_form(form_element, submit = noop) {"].find((text) => code.includes(text));
  if (!start) throw new Unsupported("$app/forms has no enhance() as it did");
  edit(source, code, start, `const kitop_window = { ${names.join(", ")} };\n${start}\n\tconst { ${names.join(", ")} } = globalThis.__desktopTabs?.form(form_element, kitop_window) ?? kitop_window;`);
  return finish(source, id);
}

/** SvelteKit's root: under the tabs' layout, each tab renders the page of its own router. */
export function rootOutlet(code: string, id: string): Edited {
  const source = new MagicString(code);
  const script = code.indexOf("</script>");
  const header = /\{#snippet node\((n(?:: RenderNode)?), (depth(?:: number)?)\)\}/.exec(code);
  if (script < 0 || !header) throw new Unsupported("unrecognized root.svelte");
  const pending = code.includes("const kitopPage =") ? "get pending() { return kitopPage; }, " : "";
  source.appendLeft(script, `
	import KitopOutlet from ${runtime("Outlet.svelte")};
	const kitopWindow = { ${pending}get page() { return page; }, get components() { return components; }, get onerror() { return onerror; }, get form() { return form; }, get error() { return error; } };
`);
  source.overwrite(header.index, header.index + header[0].length, `{#snippet node(${header[1]}, ${header[2]}, kitopView${header[1]!.includes(":") ? ": any" : ""})}\n\t{const kitopFrom = $derived(kitopView ?? kitopWindow)}`);
  edit(source, code, "bind:this={components[depth]}", "bind:this={kitopFrom.components[depth]}", 2);
  edit(source, code, "{form}", "form={kitopFrom.form}", 2);
  edit(source, code, "params={page.params}", "params={kitopFrom.page.params}", 2);
  edit(source, code, " ? onerror : undefined}", " ? kitopFrom.onerror : undefined}");
  edit(source, code, " {error} />\n\t\t{/if}", " error={kitopFrom.error} />\n\t\t{/if}", pending ? 0 : 1);
  if (pending) edit(source, code, " {error} />\n\t\t\t</KitopSkeleton>", " error={kitopFrom.error} />\n\t\t\t</KitopSkeleton>");
  if (pending) edit(source, code, "<KitopSkeleton pending={kitopPage}>", "<KitopSkeleton pending={kitopFrom.pending}>");
  edit(source, code, "{@render node(n.child, depth + 1)}", "<KitopOutlet {n} {depth} {node} view={kitopView} />");
  return finish(source, id);
}

const BOUND = /["']\$app\/(state|navigation|forms)["']/;
const SCRIPT = /<!--[^]*?-->|<script((?:\s+[^=>'"/\s]+=(?:"[^"]*"|'[^']*'|[^>\s]+)|\s+[^=>'"/\s]+)*\s*)>([\S\s]*?)<\/script>/g;

/**
 * A component's imports of `$app/state`, `$app/navigation` and `$app/forms`, taken from the tab it's
 * in. Reading `page` finds its tab by itself (see `appState`), but not after an `await` or in a timer,
 * where nothing says which component is running: here each has its own, for as long as it lives.
 */
export function bindImports(code: string, id: string): Edited | undefined {
  if (!BOUND.test(code)) return;
  const source = new MagicString(code);
  let changed = false;
  for (const match of code.matchAll(SCRIPT)) {
    const [whole, attributes, content] = match;
    // Shared by every instance: which one's tab can't be said there.
    if (content === undefined || !BOUND.test(content) || /\s(?:module\b|context=["']?module)/.test(attributes ?? "")) continue;
    const at = match.index + whole.length - "</script>".length - content.length;
    const bound: string[] = [];
    for (const node of moduleBody(content, ' lang="ts"')) {
      if (node.type !== "ImportDeclaration" || node.importKind === "type" || !/^\$app\/(state|navigation|forms)$/.test(node.source.value)) continue;
      for (const s of node.specifiers as Node[]) {
        if (s.importKind === "type") continue;
        const local = s.local.name as string;
        const kept = `__kitop_${local}`;
        if (s.type === "ImportNamespaceSpecifier") {
          source.overwrite(at + s.start, at + s.end, `* as ${kept}`);
          bound.push(`const ${local} = __kitop_bind(${kept});`);
        } else if (s.type === "ImportSpecifier") {
          source.overwrite(at + s.start, at + s.end, `${s.imported.name} as ${kept}`);
          bound.push(`const ${local} = __kitop_bind(${kept}, ${JSON.stringify(s.imported.name)});`);
        }
      }
    }
    if (!bound.length) continue;
    // On the first line, so that no other one moves. Imports come first whatever their place.
    source.appendLeft(at, ` import { bindTab as __kitop_bind } from ${runtime("bind.ts")}; ${bound.join(" ")}`);
    changed = true;
  }
  return changed ? finish(source, id) : undefined;
}

/** SvelteKit's sources for `root` (the app's), wherever node_modules is above it. */
export function kitRuntime(root: string): string | undefined {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    const kit = join(dir, "node_modules", "@sveltejs", "kit");
    if (existsSync(join(kit, "package.json"))) return join(realpathSync(kit), "src", "runtime");
    if (dir === dirname(dir)) return undefined;
  }
}

/** What in this SvelteKit isn't what `retain` expects; null when it can be used. */
export function retainProblem(kit: string | undefined): string | null {
  if (!kit) return "SvelteKit isn't installed";
  const read = (path: string) => readFileSync(join(kit, path), "utf8");
  try {
    mainRouter(new MagicString(read("client/client.js")), read("client/client.js"));
    tabRouter(read("client/client.js"), "client.js");
    tabSnapshots(read("client/snapshots.js"), "snapshots.js");
    tabQueries(read("client/remote-functions/cache.svelte.js"), "cache.svelte.js");
    appState(read("app/state/client.svelte.js"), "client.svelte.js");
    tabForms(read("app/forms/client.js"), "client.js");
    rootOutlet(read("components/root.svelte"), "root.svelte");
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The plugin: SvelteKit's client edited for the tabs, and the components' imports. */
export function retainedTabs(root: string, warn: (message: string) => void = console.warn) {
  const problem = retainProblem(kitRuntime(root));
  if (problem) warn(`kitop: <WindowTabs retain> is off with this SvelteKit, its tabs load their page again: ${problem}`);
  const client = (context: any) => context?.environment?.config?.consumer !== "server";
  return {
    problem,
    plugin: {
      name: "kitop:retained-tabs",
      // After Svelte's preprocessors, which are 'pre' too and come first in the plugins; before its compiler.
      enforce: "pre" as const,
      config: () => ({ define: { "import.meta.env.KITOP_RETAIN": JSON.stringify(!problem) } }),
      // Under `vite dev`, components of libraries are compiled ahead, by plugins of their own.
      configEnvironment(name: string, config: { consumer?: string }) {
        if (problem || (config.consumer ?? name) !== "client") return;
        const bind = runtimePath("bind.ts");
        const prebundled = {
          name: "kitop:retained-tabs",
          resolveId: { filter: { id: /[\\/]retained[\\/]bind\.ts$/ }, handler: (id: string) => (id === bind ? { id, external: true } : undefined) },
          transform: { order: "pre" as const, filter: { id: /\.svelte$/ }, handler: (code: string, id: string) => bindImports(code, id) },
        };
        return { optimizeDeps: { rolldownOptions: { plugins: [prebundled] } } };
      },
      load(id: string) {
        if (problem || !FILES.router.test(id)) return;
        const path = id.replace(/\?.*$/, "");
        return tabRouter(readFileSync(path, "utf8"), path);
      },
      transform(this: any, code: string, id: string): Edited | undefined {
        if (problem) return;
        if (FILES.root.test(id)) return rootOutlet(code, id);
        if (!client(this)) return;
        if (FILES.state.test(id)) return appState(code, id);
        if (FILES.snapshots.test(id)) return tabSnapshots(code, id);
        if (FILES.queries.test(id)) return tabQueries(code, id);
        if (FILES.remote.test(id)) return tabRemote(code, id);
        if (FILES.forms.test(id)) return tabForms(code, id);
        if (/\.svelte(?:\?v=[^&]+)?$/.test(id) && !new RegExp(KIT).test(id)) return bindImports(code, id);
      },
    },
  };
}
