import { expect, test } from "bun:test";
import { Glob } from "bun";
import { join } from "node:path";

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
    if (buildTime.test(file)) continue;
    const lines = (await Bun.file(join(src, file)).text()).split("\n");
    lines.forEach((line, i) => {
      if (line.includes("`")) return; // code in a template string runs in a page
      for (const [rule, what] of rules) if (rule.test(line)) found.push(`${file}:${i + 1} ${what}`);
    });
  }
  expect(found).toEqual([]);
});
