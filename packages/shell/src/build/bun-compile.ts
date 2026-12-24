// Compilation of staged entries into a standalone executable, shared by the macOS, Linux and
// Windows packagers.
//
// Bun 1.5+ ships `--trim` (drops the Bun CLI and unused APIs) and `--aot` (compiles JS/TS to
// native machine code at build time). `--trim` is on by default when the compiling Bun supports it;
// `--aot` is opt-in (`build.aot: true` or `$KITOP_AOT=1`) and host-only.
//
// SvelteKit's server runtime (`devalue`, `sourcemaps.js`) uses dynamic `globalThis[k]` /
// `process.getBuiltinModule` lookups that prevent Bun's automatic trimmer from stripping optional
// subsystems on its own. When compiling with AOT on Bun 1.5+, kitop scans the app's tree-shaken
// server bundle and passes an explicit `compile.trim.remove` list to `Bun.build()`, plus
// `disallowCodeGenerationFromStrings: "strict"` and `functionSource: false`. Use `build.trim.allow`
// for dynamic uses outside the scan, for example an API called by a native addon.
import { $ } from "bun";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ResolvedConfig, TrimConfig } from "../config.ts";
import { metafileInputs, shippedModules } from "./notices.ts";

export interface CompilerFeatures {
  trim: boolean;
  aot: boolean;
  /** Bun 1.5+ `Bun.build({ compile: { aot, trim: { remove, allow }, disallowCodeGenerationFromStrings, functionSource } })`. */
  trimApi: boolean;
}

const support = new Map<string, Promise<CompilerFeatures>>();

/** What this Bun's compiler supports. */
export function compilerFeatures(bun: string): Promise<CompilerFeatures> {
  let p = support.get(bun);
  if (!p) {
    p = $`${bun} build --help`.nothrow().quiet().then((r) => {
      const help = r.stdout.toString();
      return {
        trim: /^\s+--trim\b/m.test(help),
        aot: /^\s+--aot\b/m.test(help),
        trimApi: /^\s+--disallow-code-generation-from-strings\b/m.test(help),
      };
    });
    support.set(bun, p);
  }
  return p;
}

/** Build and development tools omitted by default. An explicit trim.allow takes precedence. */
export const ALWAYS_REMOVED_TRIM_FEATURES = [
  "cli", "lint", "fmt", "check", "install", "aot", "repl", "create", "upgrade", "run",
  "macros", "test", "profiler", "inspector", "source-maps",
  "reload", "open-in-editor", "process-report", "dialogs", "bun-info",
  "module-graph", "node-vm", "shadow-realm",
  "execve", "jit",
] as const;

// Match direct calls, named imports (including aliases), destructuring and string literals.
// Prefer keeping a little extra code over removing a feature the app might call.
const DETECTABLE_TRIM_FEATURES: ReadonlyArray<readonly [string, RegExp]> = [
  ["bundler", /\bBun\s*\.\s*build\b|\bbuild\b[^;\n]*["']bun["']/],
  ["plugin", /\bBun\s*\.\s*plugin\b|\bplugin\b[^;\n]*["']bun["']/],
  ["fs-router", /\bFileSystemRouter\b/],
  ["webview", /\bWebView\b/],
  ["sqlite", /bun:sqlite|node:sqlite|\bDatabase\b/],
  ["sql", /\b(?:sql|SQL)\b/],
  ["redis", /\b(?:redis|RedisClient)\b/],
  ["s3", /\b(?:s3|S3Client|S3File)\b/],
  ["webassembly", /\bWebAssembly\b|node:wasi|\.wasm\b/],
  ["image", /\bImage\b|\.image\s*\(/],
  ["archive", /\bArchive\b/],
  ["brotli", /[Bb]rotli|["']br["']/],
  ["http2", /\bhttp2\b/],
  ["http3", /\b(?:quic|http3)\b/],
  ["udp", /\b(?:udpSocket|dgram)\b/],
  ["websocket", /\bWebSocket\b/],
  ["shell", /\bBun\s*\.\s*\$|[{,\s]\$\s*[,}\s][^;\n]*["']bun["']/],
  ["temporal", /\bTemporal\b|toTemporalInstant/],
  ["intl-segmenter", /\bSegmenter\b/],
  ["html-rewriter", /\bHTMLRewriter\b/],
  ["password", /\bBun\s*\.\s*password\b|\bpassword\b[^;\n]*["']bun["']/],
  ["secrets", /\bBun\s*\.\s*secrets\b|\bsecrets\b[^;\n]*["']bun["']/],
  ["cron", /\bBun\s*\.\s*cron\b|\bcron\b[^;\n]*["']bun["']/],
  ["terminal", /\bBun\s*\.\s*Terminal\b|\bTerminal\b[^;\n]*["']bun["']/],
  ["markdown", /\bBun\s*\.\s*markdown\b|\bmarkdown\b[^;\n]*["']bun["']/],
  ["yaml", /\bBun\s*\.\s*YAML\b|\bYAML\b[^;\n]*["']bun["']/],
  ["toml", /\bBun\s*\.\s*TOML\b|\bTOML\b[^;\n]*["']bun["']/],
  ["json5", /\bBun\s*\.\s*JSON5\b|\bJSON5\b[^;\n]*["']bun["']/],
  ["jsonc", /\bBun\s*\.\s*JSONC\b|\bJSONC\b[^;\n]*["']bun["']/],
  ["jsonl", /\bBun\s*\.\s*JSONL\b|\bJSONL\b[^;\n]*["']bun["']/],
  ["xml", /\bBun\s*\.\s*XML\b|\bXML\b[^;\n]*["']bun["']/],
  ["glob", /\bBun\s*\.\s*Glob\b|\bGlob\b[^;\n]*["']bun["']/],
  ["semver", /\bBun\s*\.\s*semver\b|\bsemver\b[^;\n]*["']bun["']/],
  ["diff", /\bBun\s*\.\s*diff\b|\bdiff\b[^;\n]*["']bun["']/],
  ["color", /\bBun\s*\.\s*color\b|\bcolor\b[^;\n]*["']bun["']/],
  ["csrf", /\bBun\s*\.\s*CSRF\b|\bCSRF\b[^;\n]*["']bun["']/],
  ["url-pattern", /\bURLPattern\b/],
  ["mmap", /\bBun\s*\.\s*mmap\b|\bmmap\b[^;\n]*["']bun["']/],
  ["alloc-unsafe", /\bBun\s*\.\s*allocUnsafe\b|\ballocUnsafe\b[^;\n]*["']bun["']/],
  ["bun-jsc", /bun:jsc|node:v8/],
  ["serialize", /\bserialize\s*\(|serialization\s*:\s*["']advanced["']/],
  ["native-addons", /process\s*\.\s*dlopen|\.node["'`]/],
  ["ipc", /\bprocess\s*\.\s*(?:send|channel|connected|disconnect)\b|\bipc\b/],
];

export interface TrimPlan {
  remove: string[];
  allow: string[];
  locales?: string[];
  strictCodegen: boolean;
}

/** Locales to keep for `--trim-locales` (ignored by Bun on macOS, which uses system ICU). */
export function trimLocales(c: ResolvedConfig): string[] | undefined {
  const cfg = typeof c.build?.trim === "object" ? c.build.trim : undefined;
  if (cfg?.locales === false) return undefined;
  if (cfg?.locales !== undefined) {
    const locales = typeof cfg.locales === "string" ? cfg.locales.split(",") : cfg.locales;
    return [...new Set(locales.map((s) => s.trim()).filter(Boolean))];
  }
  return [...new Set(["en", ...(c.language ? [c.language] : []), ...Object.keys(c.locales ?? {})])];
}

/** Compute the Bun 1.5 AOT `compile.trim` plan from the app's tree-shaken bundle text and config. */
export function detectTrimPlan(bundledCode: string, c: ResolvedConfig): TrimPlan {
  const cfg: TrimConfig | undefined = typeof c.build?.trim === "object" ? c.build.trim : undefined;
  const allow = new Set<string>(cfg?.allow ?? []);
  const remove = new Set<string>(ALWAYS_REMOVED_TRIM_FEATURES);
  for (const [feature, pattern] of DETECTABLE_TRIM_FEATURES) {
    if (!pattern.test(bundledCode)) remove.add(feature);
  }
  // Keep native-addons when desktop.config or native/addons declares any.
  const hasAddons = Boolean(
    (c.addons && Object.keys(c.addons).length > 0) || (c.native && existsSync(join(c.native, "addons"))),
  );
  if (hasAddons) remove.delete("native-addons");
  // Drop the JS parser/interpreter unless explicitly requested via trim.allow: ["interpreter"].
  const strictCodegen = !allow.has("interpreter");
  if (strictCodegen) remove.add("interpreter");
  for (const extra of cfg?.remove ?? []) remove.add(extra);
  for (const kept of allow) remove.delete(kept);
  return {
    remove: [...remove],
    allow: [...allow],
    locales: trimLocales(c),
    strictCodegen,
  };
}

/** The trim / aot CLI flags for this build; `aot` false where it can't apply (cross-compiling). */
export async function sizeFlags(c: ResolvedConfig, bun: string, opts: { aot: boolean; warn: (m: string) => void }): Promise<string[]> {
  const has = await compilerFeatures(bun);
  const flags: string[] = [];
  if (c.build?.trim ?? has.trim) {
    if (has.trim) {
      flags.push("--trim");
      const locales = trimLocales(c);
      if (locales?.length) flags.push(`--trim-locales=${locales.join(",")}`);
    } else opts.warn("build.trim: this Bun has no --trim (requires Bun 1.5+: build.bun or $KITOP_BUN) — skipped");
  }
  if (c.build?.aot && opts.aot) {
    if (has.aot) flags.push("--aot");
    else opts.warn("build.aot: this Bun has no --aot (requires Bun 1.5+: build.bun or $KITOP_BUN) — skipped");
  }
  return flags;
}

// The Bun runtime in the executable obeys these before any of the app's code runs: BUN_BE_BUN=1
// makes it the bun command line, BUN_OPTIONS=--preload runs a file in it, BUN_INSPECT (and its
// _CONNECT_TO, _PRELOAD) opens a debugger on it. In a build made to be distributed, whoever starts
// the app would borrow its identity (its keychain items, its OS permissions) that way. Bun has no
// flag for this. The same length under another name: the runtime never finds them set.
const RUNTIME_SWITCHES = ["BUN_BE_BUN", "BUN_OPTIONS", "BUN_INSPECT"];

export function closeRuntimeSwitches(exe: string): void {
  const bytes = readFileSync(exe);
  for (const name of RUNTIME_SWITCHES) {
    let found = 0;
    for (const encoding of ["latin1", "utf16le"] as const) {
      const wanted = Buffer.from(name, encoding);
      const other = Buffer.from(`KTP${name.slice(3)}`, encoding);
      for (let at = bytes.indexOf(wanted); at >= 0; at = bytes.indexOf(wanted, at + wanted.length), found++) other.copy(bytes, at);
    }
    // A Bun that keeps it some other way: better no build than one that still obeys.
    if (!found) throw new Error(`${name} isn't in the Bun runtime of ${exe}: this Bun can't be closed for a build to distribute. Pin the Bun version kitop was tested with.`);
  }
  writeFileSync(exe, bytes);
}

export interface CompileOptions {
  /** Resolved config, used for Bun 1.5 AOT bundle-guided trim detection. */
  config: ResolvedConfig;
  /** Windows PE metadata when compiling natively on a Windows host with AOT. */
  windows?: Bun.CompileBuildOptions["windows"];
}

/** Fast tree-shaken bundle in memory to inspect which optional Bun features the app references. */
async function bundleTextForScan(entrypoints: string[]): Promise<string> {
  const r = await Bun.build({ entrypoints, target: "bun", throw: false });
  if (!r.success) throw new Error(`Cannot scan the app for build.trim:\n${r.logs.map(String).join("\n")}`);
  const code = r.outputs.filter((o) => o.kind === "entry-point" || o.kind === "chunk");
  if (!code.length) throw new Error("Cannot scan the app for build.trim: Bun emitted no code");
  return (await Promise.all(code.map((o) => o.text()))).join("\n");
}

/** Run `Bun.build({ compile: { aot: true, ... } })`, either in-process or in `bun` when overridden. */
async function runAotBuild(
  bun: string,
  stage: string,
  entrypoints: string[],
  out: string,
  plan: TrimPlan | null,
  windows?: CompileOptions["windows"],
): Promise<string[]> {
  const compileOpts: Record<string, unknown> = {
    aot: true,
    outfile: out,
    autoloadBunfig: false,
    autoloadDotenv: false,
  };
  if (plan) {
    compileOpts.functionSource = false;
    if (plan.strictCodegen) compileOpts.disallowCodeGenerationFromStrings = "strict";
    compileOpts.trim = {
      ...(plan.allow.length ? { allow: plan.allow } : {}),
      ...(plan.remove.length ? { remove: plan.remove } : {}),
      ...(plan.locales?.length ? { locales: plan.locales } : {}),
    };
  }
  if (windows) compileOpts.windows = windows;

  if (bun === process.execPath) {
    const r = await Bun.build({ entrypoints, metafile: true, throw: false, compile: compileOpts as Bun.CompileBuildOptions });
    if (!r.success) {
      throw new Error(`bun build --compile --aot failed:\n${r.logs.map(String).join("\n")}`);
    }
    if (!r.metafile) throw new Error("Bun didn't report which modules it compiled for THIRD_PARTY_NOTICES.txt");
    return metafileInputs(r.metafile, process.cwd());
  }

  // Custom `build.bun` / `$KITOP_BUN`: invoke `Bun.build` inside that Bun binary.
  const meta = join(stage, "compile-meta.json");
  const script = `
    const { entrypoints, compile, meta } = JSON.parse(process.argv[1]);
    const r = await Bun.build({ entrypoints, metafile: true, throw: false, compile });
    if (!r.success) { console.error(r.logs.map(String).join("\\n")); process.exit(1); }
    await Bun.write(meta, JSON.stringify(r.metafile));
  `;
  const payload = JSON.stringify({ entrypoints, compile: compileOpts, meta });
  const r = await $`${bun} -e ${script} ${payload}`.cwd(stage).nothrow().quiet();
  if (r.exitCode !== 0) {
    throw new Error(`bun build --compile --aot failed:\n${r.stderr.toString()}${r.stdout.toString().slice(-4000)}`);
  }
  return metafileInputs(readFileSync(meta, "utf8"), stage);
}

/** Compile the staged entries. On Bun 1.5+ host AOT builds, uses `Bun.build()` with bundle-guided
 *  `compile.trim.remove` and strict no-codegen; otherwise invokes `bun build --compile`. Returns
 *  whether the resulting binary was compiled ahead of time. */
export async function compileStaged(
  bun: string,
  stage: string,
  out: string,
  flags: string[],
  warn: (m: string) => void,
  distributed: boolean,
  opts: CompileOptions,
): Promise<{ aot: boolean }> {
  const entrypoints = [join(stage, "desktop-main.js"), join(stage, "desktop-supervisor.js"), join(stage, "desktop-worker.js")];
  // Bun would read the app's tsconfig.json, and an AOT build stops at what only a type checker knows of (contentMappers).
  await Bun.write(join(stage, "tsconfig.json"), "{}\n");
  const has = await compilerFeatures(bun);
  const useAotApi = flags.includes("--aot") && has.trimApi;

  if (useAotApi) {
    const wantTrim = flags.includes("--trim");
    let plan: TrimPlan | null = null;
    if (wantTrim) {
      const code = await bundleTextForScan(entrypoints);
      plan = detectTrimPlan(code, opts.config);
    }
    const inputs = await runAotBuild(bun, stage, entrypoints, out, plan, opts.windows);
    for (const input of inputs) shippedModules().add(input);
    if (distributed) closeRuntimeSwitches(out);
    return { aot: true };
  }

  // What it bundles, for the app's third-party notices (notices.ts).
  const meta = join(stage, "compile-meta.json");
  const run = (f: string[]) => $`${bun} build --compile ${f} --metafile=${meta} ${entrypoints} --outfile ${out}`.cwd(stage).nothrow().quiet();
  let r = await run(flags);
  if (r.exitCode !== 0 && flags.includes("--trim") && /doesn't support --trim/.test(r.stderr.toString())) {
    warn("--trim: this target's Bun runtime can't be trimmed (cross build) — built without");
    r = await run(flags.filter((f) => f !== "--trim" && !f.startsWith("--trim-locales")));
  }
  if (r.exitCode !== 0) throw new Error(`bun build --compile failed:\n${r.stderr.toString()}${r.stdout.toString().slice(-4000)}`);
  for (const input of metafileInputs(readFileSync(meta, "utf8"), stage)) shippedModules().add(input);
  if (distributed) closeRuntimeSwitches(out);
  return { aot: flags.includes("--aot") };
}
