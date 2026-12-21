// What kitop relies on in SvelteKit that isn't public: the options its setup plugin shows (`api.options`),
// which kitop reads and changes before SvelteKit builds from them. Against the SvelteKit installed here,
// and in CI against its newest release in the peer range: a SvelteKit that changes them fails here first.
import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, join } from "node:path";
import { sveltekit } from "@sveltejs/kit/vite";
import { compile } from "svelte/compiler";
import { createBuilder } from "vite";
import kit from "@sveltejs/kit/package.json";
import { flatPlugins, kitOptions, kitOptionsProblem, routesOverlay } from "./routes-overlay.js";
import { desktop } from "./plugin.js";
import { ROUTER_QUERY, bindImports, kitRuntime, retainedTabs, retainProblem, tabRouter } from "./tabs/retained/kit.ts";

// In the package, so that the project's files find svelte and SvelteKit in its node_modules.
const shellRoot = join(import.meta.dir, "..");
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

test("sveltekit() shows the options kitop reads", async () => {
  expect(kitOptionsProblem(await flatPlugins(sveltekit()))).toBeNull();
});

test("the desktop and website plugins map runtime edits back to SvelteKit's client and server", async () => {
  const cwd = process.cwd();
  const env = process.env.NODE_ENV;
  const target = process.env.KITOP_TARGET;
  const dir = mkdtempSync(join(shellRoot, ".kit-contract-"));
  dirs.push(dir);
  try {
    process.chdir(dir);
    process.env.NODE_ENV = "production";
    delete process.env.KITOP_TARGET;
    const plugins = await flatPlugins([desktop({ website: false, config: { appName: "Contract" } }), desktop()]);
    const marker = plugins.find((p) => p.name === "kitop:hydration-marker");
    const host = plugins.find((p) => p.name === "kitop:website-host");
    const runtime = join(dirname(require.resolve("@sveltejs/kit/package.json")), "src/runtime");
    for (const [file, wrapper, token] of [
      ["client/client.js", "data-desktop-hydrated", "resolve_intent(url, 'goto')"],
      ["server/index.js", "__desktopWithRequest(request", "import('./instance.js')"],
    ] as const) {
      const id = join(runtime, file).replaceAll("\\", "/");
      const source = readFileSync(id, "utf8");
      const position = (code: string) => {
        const lines = code.split("\n");
        const line = lines.findIndex((s) => s.includes(token));
        expect(line).toBeGreaterThan(-1);
        return [line, lines[line]!.indexOf(token)] as const;
      };
      const [originalLine, originalColumn] = position(source);
      for (const plugin of [marker, host]) {
        const result = plugin.transform(source, id);
        expect(result.code).toContain(plugin === marker ? wrapper : "website.js");
        expect(result.map.sourcesContent).toEqual([source]);
        const map = new SourceMap(JSON.parse(result.map.toString()));
        expect(map.findEntry(...position(result.code))).toMatchObject({ originalSource: id, originalLine, originalColumn });
      }
    }
    for (const plugin of [marker, host]) expect(plugin.transform("export const value = 42;", "app.js")).toBeUndefined();
  } finally {
    process.chdir(cwd);
    if (target === undefined) delete process.env.KITOP_TARGET;
    else process.env.KITOP_TARGET = target;
    if (env === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = env;
  }
});

test("without them, both sides fail and name the SvelteKit installed", async () => {
  const changed = [{ name: "vite-plugin-sveltekit-setup", api: {} }];
  await expect(kitOptions(changed, shellRoot)).rejects.toThrow(`SvelteKit ${kit.version} doesn't show its options the way kitop reads them`);
  const web = routesOverlay("web").config.handler;
  await expect(web({ root: shellRoot, plugins: changed })).rejects.toThrow(`SvelteKit ${kit.version}`);
  await expect(web({ root: shellRoot, plugins: [{ name: "vite-plugin-svelte" }] })).rejects.toThrow(`desktop() goes next to SvelteKit's plugin, plugins: [sveltekit(), desktop()], and there's none here (SvelteKit ${kit.version})`);
});

test("skeletons wrap only Kit's leaf, on both sides, with the original component binding and source map", async () => {
  const dir = mkdtempSync(join(shellRoot, ".kit-contract-"));
  dirs.push(dir);
  const routes = join(dir, "pages");
  mkdirSync(routes);
  writeFileSync(join(routes, "+page.svelte"), "<p>Page</p>");
  const id = join(dirname(require.resolve("@sveltejs/kit/package.json")), "src/runtime/components/root.svelte").replaceAll("\\", "/");
  const code = readFileSync(id, "utf8");
  const config = async (side: "desktop" | "web", options?: false | { delay: number; minDuration: number }) => {
    const plugin = routesOverlay(side, {}, options);
    const plugins = await flatPlugins(sveltekit({ files: { routes: "pages" } }));
    await plugin.config.handler({ root: dir, plugins });
    expect(plugin.transform.filter.id.test(id + "?v=abc")).toBe(true);
    expect(plugin.transform.filter.id.test(id + "?svelte&type=style")).toBe(false);
    return plugin.transform.handler(code, id);
  };
  expect(await config("web")).toBeUndefined();
  writeFileSync(join(routes, "skeleton.svelte"), "<p>Loading</p>");
  expect(await config("desktop", false)).toBeUndefined();
  for (const side of ["desktop", "web"] as const) {
    const result = await config(side, { delay: 0, minDuration: 150 });
    expect(result.code).toContain('{"delay":0,"minDuration":150}');
    expect(result.code).toContain('pages/skeleton.svelte');
    expect(result.code.match(/<KitopSkeleton /g)).toHaveLength(1);
    expect(result.code.indexOf("<KitopSkeleton ")).toBeGreaterThan(result.code.indexOf("{@render node(n.child, depth + 1)}"));
    const line = (source: string) => source.split("\n").findLastIndex((s) => s.includes("<Component bind:this={components[depth]}"));
    const at = line(result.code);
    expect(at).toBeGreaterThan(0);
    expect(new SourceMap(JSON.parse(result.map.toString())).findEntry(at, 3)).toMatchObject({ originalSource: id, originalLine: line(code) });
  }
});

// --- <WindowTabs retain>: a router per tab, made from SvelteKit's client (src/tabs/retained/kit.ts) ---

const parses = (code: string) => void new Bun.Transpiler({ loader: "js" }).scanImports(code);

test("retain: every edit to SvelteKit's client finds what it expects, and maps back to it", () => {
  const runtime = kitRuntime(shellRoot)!;
  expect(retainProblem(runtime)).toBeNull();
  const { problem, plugin } = retainedTabs(shellRoot, (message) => { throw new Error(message); });
  expect(problem).toBeNull();
  expect(plugin.config()).toEqual({ define: { "import.meta.env.KITOP_RETAIN": "true" } });
  const page = { environment: { config: { consumer: "client" } } };
  const server = { environment: { config: { consumer: "server" } } };
  const at = (file: string) => join(runtime, file).replaceAll("\\", "/");
  for (const [file, token] of [["app/state/client.svelte.js", "export const updated"], ["app/forms/client.js", "addEventListener.call(form_element, 'submit'"], ["client/snapshots.js", "export function init_snapshots"]] as const) {
    const source = readFileSync(at(file), "utf8");
    const result = plugin.transform.call(page, source, `${at(file)}?v=abc`)!;
    expect(result.code).toContain("__desktopTabs?.");
    parses(result.code);
    const line = (code: string) => code.split("\n").findIndex((l) => l.includes(token));
    expect(line(source)).toBeGreaterThan(-1);
    expect(new SourceMap(JSON.parse(result.map.toString())).findEntry(line(result.code), 3)).toMatchObject({ originalLine: line(source) });
    // The server renders one page, for the only tab it knows.
    expect(plugin.transform.call(server, source, at(file))).toBeUndefined();
  }
  const router = plugin.load(`${at("client/client.js")}?${ROUTER_QUERY}`)!;
  parses(router.code);
  expect(router.code).toContain("export function createRouter(kitop_tab, kitop_main) {");
  expect(router.code.match(/^export /gm)).toHaveLength(1); // everything else is the call's
  expect(plugin.load(at("client/client.js"))).toBeUndefined();
});

test("retain: root.svelte renders each tab's page under the tabs' layout, on both sides, with a skeleton or without", async () => {
  const id = join(kitRuntime(shellRoot)!, "components/root.svelte").replaceAll("\\", "/");
  const { plugin } = retainedTabs(shellRoot);
  const dir = mkdtempSync(join(shellRoot, ".kit-contract-"));
  dirs.push(dir);
  mkdirSync(join(dir, "pages"));
  writeFileSync(join(dir, "pages/+page.svelte"), "<p>Page</p>");
  writeFileSync(join(dir, "pages/skeleton.svelte"), "<p>Loading</p>");
  const overlay = routesOverlay("desktop", {}, { delay: 0, minDuration: 0 });
  await overlay.config.handler({ root: dir, plugins: await flatPlugins(sveltekit({ files: { routes: "pages" } })) });
  const source = readFileSync(id, "utf8");
  for (const consumer of ["client", "server"]) {
    for (const code of [source, overlay.transform.handler(source, id).code]) {
      const result = plugin.transform.call({ environment: { config: { consumer } } }, code, id)!;
      expect(result.code.match(/<KitopOutlet /g)).toHaveLength(1);
      expect(result.code).not.toContain("@render node(n.child");
      expect(() => compile(result.code, { filename: id, generate: consumer as "client" | "server" })).not.toThrow();
    }
  }
});

test("retain: a SvelteKit that changed turns it off, said once, and nothing is edited", () => {
  const dir = mkdtempSync(join(shellRoot, ".kit-contract-"));
  dirs.push(dir);
  const kitDir = join(dir, "node_modules/@sveltejs/kit");
  mkdirSync(kitDir, { recursive: true });
  cpSync(join(dirname(require.resolve("@sveltejs/kit/package.json")), "src"), join(kitDir, "src"), { recursive: true });
  writeFileSync(join(kitDir, "package.json"), JSON.stringify({ name: "@sveltejs/kit", version: kit.version }));
  const client = join(kitRuntime(dir)!, "client/client.js");
  expect(retainProblem(kitRuntime(dir))).toBeNull();
  const source = readFileSync(client, "utf8");
  for (const [from, to, problem] of [
    ["async function load_nearest_error_page(", "async function nearest_error_page(", "load_nearest_error_page"],
    ["let container;", "let root_element;", "container"],
    ["\taccept();\n\n", "\taccept();\n", "accept()"],
  ] as const) {
    expect(source).toContain(from);
    writeFileSync(client, source.replace(from, to));
    const said: string[] = [];
    const { plugin } = retainedTabs(dir, (message) => said.push(message));
    expect(said).toHaveLength(1);
    expect(said[0]).toStartWith("kitop: <WindowTabs retain> is off with this SvelteKit");
    expect(said[0]).toContain(problem);
    expect(plugin.config()).toEqual({ define: { "import.meta.env.KITOP_RETAIN": "false" } });
    const page = { environment: { config: { consumer: "client" } } };
    expect(plugin.load(`${client}?${ROUTER_QUERY}`)).toBeUndefined();
    expect(plugin.transform.call(page, readFileSync(join(kitRuntime(dir)!, "components/root.svelte"), "utf8"), join(kitRuntime(dir)!, "components/root.svelte"))).toBeUndefined();
  }
  expect(retainProblem(kitRuntime(join(dir, "node_modules/@sveltejs/kit/src")) && undefined)).toBe("SvelteKit isn't installed");
});

test("retain: a component's imports of page, navigating and goto are its tab's, whatever their names", () => {
  const source = `<script module>\n\timport { page as shared } from '$app/state';\n</script>\n<script lang="ts">\n\timport type { Page } from '@sveltejs/kit';\n\timport { page, navigating as nav, type updated } from "$app/state";\n\timport * as navigation from '$app/navigation';\n\timport { enhance } from '$app/forms';\n\timport { other } from './other';\n\tlet { a }: { a: Page } = $props();\n</script>\n{page.url} {nav.to} {a}\n`;
  const bound = bindImports(source, "/app/src/Some.svelte")!;
  expect(bound.code).toContain("import { page as shared } from '$app/state';"); // no instance, no tab
  expect(bound.code).toContain('import { page as __kitop_page, navigating as __kitop_nav, type updated } from "$app/state";');
  for (const line of ['const page = __kitop_bind(__kitop_page, "page");', 'const nav = __kitop_bind(__kitop_nav, "navigating");', "const navigation = __kitop_bind(__kitop_navigation);", 'const enhance = __kitop_bind(__kitop_enhance, "enhance");']) expect(bound.code).toContain(line);
  expect(bound.code.split("\n")).toHaveLength(source.split("\n").length); // no line moved
  expect(() => compile(bound.code, { filename: "Some.svelte" })).not.toThrow();
  // A library's, which Vite compiles ahead in dev.
  const { plugin } = retainedTabs(shellRoot);
  const [prebundled] = plugin.configEnvironment("client", {})!.optimizeDeps.rolldownOptions.plugins;
  expect(prebundled!.transform.handler(source, "/app/node_modules/some/Some.svelte")!.code).toBe(bound.code);
  expect(plugin.configEnvironment("ssr", {})).toBeUndefined();
  expect(bindImports("<script>\n\timport { other } from './other';\n</script>", "/app/src/Other.svelte")).toBeUndefined();
  expect(bindImports("<!-- <script>import { page } from '$app/state';</script> --><p>No script</p>", "/app/src/Comment.svelte")).toBeUndefined();
});

// Links: Windows makes them only in Developer Mode.
test.skipIf(process.platform === "win32")("what kitop changes in them is what SvelteKit builds: the routes, the hooks, the adapter", async () => {
  const dir = mkdtempSync(join(shellRoot, ".kit-contract-"));
  dirs.push(dir);
  const files: Record<string, string> = {
    "src/app.html": "<!doctype html><html><head>%sveltekit.head%</head><body>%sveltekit.body%</body></html>\n",
    "src/routes/+page.svelte": "<p>CONTRACT_WEB_PAGE</p>\n",
    "src/routes/+page.desktop.svelte": "<p>CONTRACT_DESKTOP_PAGE</p>\n",
    "src/routes/skeleton.svelte": "<p>CONTRACT_PLACEHOLDER</p>\n",
    "src/hooks.server.ts": "export const handle = ({ event, resolve }) => resolve(event, { transformPageChunk: ({ html }) => html + 'CONTRACT_WEB_HOOK' });\n",
    "src/hooks.server.desktop.ts": "export const handle = ({ event, resolve }) => resolve(event, { transformPageChunk: ({ html }) => html + 'CONTRACT_DESKTOP_HOOK' });\n",
  };
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  let adapted = false;
  const adapter = {
    name: "contract",
    adapt(builder: { writeServer(dir: string): void; writeClient(dir: string): void }) {
      adapted = true;
      builder.writeServer(join(dir, "out"));
      builder.writeClient(join(dir, "client"));
    },
  };
  // What the shell's adapter plugin does for a desktop target, with this adapter.
  const swap = { name: "contract:adapter", enforce: "pre", config: { order: "pre", handler: async (user: { plugins?: unknown }) => void ((await kitOptions(user.plugins, dir)).adapter = adapter) } };
  // SvelteKit takes the project from the working directory, as `vite build` there would.
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const builder = await createBuilder({ root: dir, configFile: false, logLevel: "silent", plugins: [sveltekit({ adapter: { name: "project", adapt() {} } }), routesOverlay("desktop"), swap] });
    await builder.buildApp();
  } finally {
    process.chdir(cwd);
  }
  expect(adapted).toBe(true);
  const server = readdirSync(join(dir, "out"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".js"))
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
    .join("\n");
  expect(server).toContain("CONTRACT_DESKTOP_PAGE");
  expect(server).not.toContain("CONTRACT_WEB_PAGE");
  expect(server).toContain("CONTRACT_DESKTOP_HOOK");
  expect(server).not.toContain("CONTRACT_WEB_HOOK");
  expect(server).not.toContain("CONTRACT_PLACEHOLDER");
  const client = readdirSync(join(dir, "client"), { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".js"))
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"));
  expect(client.some((s) => s.includes("CONTRACT_PLACEHOLDER"))).toBe(true);
}, 120_000);
