import { afterAll, expect, test } from "bun:test";
import { Glob } from "bun";
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../config.ts";
import { ALWAYS_REMOVED_TRIM_FEATURES, compilerFeatures, compileStaged, detectTrimPlan, sizeFlags, trimLocales } from "./bun-compile.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function tempDir(prefix = "kitop-compile-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function cfg(overrides: Parameters<typeof resolveConfig>[1] = {}) {
  return resolveConfig(tempDir("kitop-cfg-"), { appName: "TestApp", identifier: "com.example.test", ...overrides });
}

test("compilerFeatures detects Bun 1.5+ AOT and trim capabilities", async () => {
  const f = await compilerFeatures(process.execPath);
  if (Bun.semver.order(Bun.version, "1.5.0") >= 0) {
    expect(f).toEqual({ trim: true, aot: true, trimApi: true });
  } else {
    expect(typeof f.trim).toBe("boolean");
    expect(typeof f.aot).toBe("boolean");
    expect(typeof f.trimApi).toBe("boolean");
  }
});

test("detectTrimPlan strips unused optional subsystems and interpreter by default", () => {
  const plan = detectTrimPlan("console.log('minimal app');", cfg());
  for (const f of ALWAYS_REMOVED_TRIM_FEATURES) expect(plan.remove).toContain(f);
  expect(plan.remove).toContain("sqlite");
  expect(plan.remove).toContain("webassembly");
  expect(plan.remove).toContain("brotli");
  expect(plan.remove).toContain("native-addons");
  expect(plan.remove).toContain("ipc");
  expect(plan.remove).toContain("interpreter");
  expect(plan.strictCodegen).toBe(true);
  expect(plan.locales).toEqual(["en"]);
});

test("detectTrimPlan keeps features referenced in the bundle or desktop.config", () => {
  const code = `
    import { Database } from "bun:sqlite";
    const mod = await WebAssembly.compile(bytes);
    process.send?.({ ok: true });
    const h = new HTMLRewriter();
  `;
  const plan = detectTrimPlan(code, cfg({ addons: { fast: "addons/fast.node" }, language: "fr", locales: { de: { name: "Test" } } }));
  expect(plan.remove).not.toContain("sqlite");
  expect(plan.remove).not.toContain("webassembly");
  expect(plan.remove).not.toContain("ipc");
  expect(plan.remove).not.toContain("html-rewriter");
  expect(plan.remove).not.toContain("native-addons");
  // Unreferenced features are still removed.
  expect(plan.remove).toContain("redis");
  expect(plan.remove).toContain("s3");
  expect(plan.remove).toContain("brotli");
  expect(plan.locales).toEqual(["en", "fr", "de"]);
});

test("detectTrimPlan honors trim.allow, trim.remove, and trim.locales", () => {
  const plan = detectTrimPlan("console.log('app');", cfg({
    build: {
      aot: true,
      trim: { allow: ["interpreter", "sqlite"], remove: ["dns"], locales: "en, ja" },
    },
  }));
  expect(plan.strictCodegen).toBe(false);
  expect(plan.remove).not.toContain("interpreter");
  expect(plan.remove).not.toContain("sqlite");
  expect(plan.allow).toEqual(["interpreter", "sqlite"]);
  expect(plan.remove).toContain("dns");
  expect(plan.locales).toEqual(["en", "ja"]);

  expect(trimLocales(cfg({ build: { trim: { locales: false } } }))).toBeUndefined();
});

test("sizeFlags respects build.trim, build.aot, and host-only AOT", async () => {
  const has = await compilerFeatures(process.execPath);
  const warns: string[] = [];
  const off = await sizeFlags(cfg({ build: { trim: false, aot: false } }), process.execPath, { aot: true, warn: (m) => warns.push(m) });
  expect(off).toEqual([]);

  const cross = await sizeFlags(cfg({ build: { aot: true } }), process.execPath, { aot: false, warn: (m) => warns.push(m) });
  expect(cross).not.toContain("--aot");
  if (has.trim) expect(cross).toContain("--trim");

  const host = await sizeFlags(cfg({ build: { aot: true, trim: { locales: false } } }), process.execPath, { aot: true, warn: (m) => warns.push(m) });
  if (has.aot) expect(host).toContain("--aot");
  if (has.trim) {
    expect(host).toContain("--trim");
    expect(host.some((f) => f.startsWith("--trim-locales"))).toBe(false);
  }
});

test("KITOP_AOT env var overrides build.aot in resolveConfig", () => {
  const prev = process.env.KITOP_AOT;
  try {
    process.env.KITOP_AOT = "1";
    expect(cfg().build?.aot).toBe(true);
    process.env.KITOP_AOT = "0";
    expect(cfg({ build: { aot: true } }).build?.aot).toBe(false);
  } finally {
    if (prev === undefined) delete process.env.KITOP_AOT;
    else process.env.KITOP_AOT = prev;
  }
});

test("trim keeps named imports and lets allow override remove", () => {
  const plan = detectTrimPlan(`
    import { s3, redis as cache, Image, sql, Archive } from "bun";
    import { connect } from "http2";
    const { Segmenter } = Intl;
    const client = globalThis.WebSocket;
  `, cfg({ build: { trim: { allow: ["sqlite"], remove: ["sqlite", "websocket"], locales: [" en ", "de", "de", ""] } } }));
  for (const name of ["sqlite", "s3", "redis", "image", "sql", "archive", "http2", "intl-segmenter"]) expect(plan.remove).not.toContain(name);
  expect(plan.remove).toContain("websocket");
  expect(plan.locales).toEqual(["en", "de"]);
});

const hasAot = Bun.semver.order(Bun.version, "1.5.0") >= 0;

function stageApp() {
  const stage = tempDir("kitop-stage-");
  const out = join(stage, process.platform === "win32" ? "app-bin.exe" : "app-bin");
  writeFileSync(join(stage, "desktop-main.js"), `
    import { Database } from "bun:sqlite";
    const db = new Database(":memory:");
    const { n } = db.query("SELECT 42 AS n").get();
    let code;
    try { code = new Function("return " + process.argv[2])(); } catch (e) { code = e.name; }
    console.log(JSON.stringify({ n, code, env: process.env.KITOP_AUTOLOAD }));
  `);
  writeFileSync(join(stage, "desktop-supervisor.js"), "export {};\n");
  writeFileSync(join(stage, "desktop-worker.js"), "export {};\n");
  writeFileSync(join(stage, ".env"), "KITOP_AUTOLOAD=unexpected\n");
  return { stage, out };
}

test.if(hasAot)("the AOT binary keeps SQLite, disables code generation and ignores runtime switches", async () => {
  const { stage, out } = stageApp();
  const config = cfg({ build: { aot: true } });
  const result = await compileStaged(process.execPath, stage, out, ["--trim", "--aot"], () => {}, true, { config });
  expect(result.aot).toBe(true);
  // Patching the runtime switches invalidates Bun's ad-hoc Mach-O signature. The packager signs next.
  if (process.platform === "darwin") expect(Bun.spawnSync(["/usr/bin/codesign", "--force", "-s", "-", out]).exitCode).toBe(0);
  for (const value of ["0", "1"]) {
    const run = Bun.spawnSync([out, "42"], { cwd: stage, env: { ...process.env, BUN_BE_BUN: value } });
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout.toString())).toEqual({ n: 42, code: "EvalError" });
  }
}, 60_000);

test.if(hasAot)("a separate Bun compiler honors trim.allow and records its inputs", async () => {
  const { stage, out } = stageApp();
  const config = cfg({ build: { aot: true, bun: "bun", trim: { allow: ["interpreter"], locales: ["en", "fr"] } } });
  await compileStaged("bun", stage, out, ["--trim", "--aot"], () => {}, false, { config });
  const run = Bun.spawnSync([out, "42"], { cwd: stage });
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString())).toEqual({ n: 42, code: 42 });
  const { inputs } = await Bun.file(join(stage, "compile-meta.json")).json();
  expect(Object.keys(inputs).some((file) => file.endsWith("desktop-worker.js"))).toBe(true);
}, 60_000);

test.if(hasAot)("what the app's tsconfig.json has for its type checker doesn't stop the build", async () => {
  const app = tempDir("kitop-app-"), stage = join(app, "stage"), { stage: made } = stageApp();
  cpSync(made, stage, { recursive: true });
  writeFileSync(join(app, "tsconfig.json"), JSON.stringify({ contentMappers: [{ package: "@sveltejs/ts-content-mapper", include: ["src/**/*.svelte"] }] }));
  const out = join(stage, process.platform === "win32" ? "app-bin.exe" : "app-bin");
  const result = await compileStaged(process.execPath, stage, out, ["--trim", "--aot"], () => {}, false, { config: cfg({ build: { aot: true } }) });
  expect(result.aot).toBe(true);
  expect(Bun.spawnSync([out, "42"], { cwd: stage }).exitCode).toBe(0);
}, 60_000);

test.if(hasAot)("a failed scan never turns into a trim plan for an empty app", async () => {
  const { stage, out } = stageApp();
  writeFileSync(join(stage, "desktop-worker.js"), 'import "./missing.js";');
  await expect(compileStaged(process.execPath, stage, out, ["--trim", "--aot"], () => {}, false, { config: cfg() }))
    .rejects.toThrow("missing.js");
  expect(existsSync(out)).toBe(false);
});

// Bun's --trim (1.4.6-canary.1) keeps every Bun API, ~30 MB, as soon as the program touches
// globalThis in a way it can't follow: it might be reaching `eval` or `Bun.build` through it.
// What it can't follow, measured on small programs:
//   const g = globalThis           an alias, even used with fixed names only
//   globalThis[key] ??= value      `globalThis[key] ?? (globalThis[key] = value)` is fine
//   globalThis[KEY]                a key held in a variable: Vite's chunks turn a module's
//                                  `const` into a `var`, so only `Symbol.for('…')` written there holds
//   globalThis.fn()                a call through it: read `fn` into a local first
// The code that goes into the executable keeps to that.
test("code the executable runs touches globalThis the way --trim can follow", async () => {
  const src = join(import.meta.dir, "..");
  const buildTime = /^(build\/|vite\.ts$|cli|create|dev\/|adapter\.js$|.*\.test\.ts$|push\/service-worker\.js$)/;
  const rules: [RegExp, string][] = [
    [/=\s*globalThis\b(\s+as\s+.*)?;\s*(\/\/.*)?$/, "alias"],
    [/globalThis\b.*\]\s*\?\?=/, "??="],
    [/globalThis(\s+as\s+[^)]*\))?\[(?!Symbol\.for\(['"][^'"]+['"]\)\])/, "key not written as Symbol.for('…')"],
  ];
  const found: string[] = [];
  for await (const file of new Glob("**/*.{ts,js}").scan(src)) {
    if (buildTime.test(file.replaceAll("\\", "/"))) continue;
    const lines = (await Bun.file(join(src, file)).text()).split("\n");
    lines.forEach((line, i) => {
      if (line.includes("`")) return; // code in a template string runs in a page
      for (const [rule, what] of rules) if (rule.test(line)) found.push(`${file}:${i + 1} ${what}`);
    });
  }
  expect(found).toEqual([]);
});
