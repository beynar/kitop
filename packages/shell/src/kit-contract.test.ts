// What kitop relies on in SvelteKit that isn't public: the options its setup plugin shows (`api.options`),
// which kitop reads and changes before SvelteKit builds from them. Against the SvelteKit installed here,
// and in CI against its newest release in the peer range: a SvelteKit that changes them fails here first.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, join } from "node:path";
import { sveltekit } from "@sveltejs/kit/vite";
import { createBuilder } from "vite";
import kit from "@sveltejs/kit/package.json";
import { flatPlugins, kitOptions, kitOptionsProblem, routesOverlay } from "./routes-overlay.js";
import { desktop } from "./plugin.js";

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
