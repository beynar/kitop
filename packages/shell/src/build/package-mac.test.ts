import { expect, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../config.ts";
import { associatedDomains, dmgVolumeKB, entitlements, notarySubmit, verifyCodesign } from "./package.ts";

test("notarytool: no answer is tried again, a refusal isn't, and it stops somewhere", async () => {
  const replies = (...outs: string[]) => {
    const asked: string[][] = [];
    return { asked, run: async (argv: string[]) => (asked.push(argv), outs[asked.length - 1] ?? "") };
  };
  const flaky = replies("", "not json", '{"status":"Accepted","id":"1"}');
  expect(await notarySubmit("a.zip", "p", flaky.run, 0)).toMatchObject({ status: "Accepted" });
  expect(flaky.asked.length).toBe(3);
  expect(flaky.asked[0]).toContain("--timeout");

  const invalid = replies('{"status":"Invalid","id":"2"}');
  expect(await notarySubmit("a.zip", "p", invalid.run, 0)).toMatchObject({ status: "Invalid" });
  expect(invalid.asked.length).toBe(1);

  const waitRanOut = replies('{"status":"In Progress"}', '{"status":"In Progress"}', '{"status":"In Progress"}', '{"status":"Accepted"}');
  expect(await notarySubmit("a.zip", "p", waitRanOut.run, 0)).toMatchObject({ status: "In Progress" });
  expect(waitRanOut.asked.length).toBe(3);
});

test.if(process.platform === "darwin")("for real: what doesn't verify stops the build", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kitop-codesign-"));
  try {
    const file = join(dir, "tool");
    copyFileSync("/usr/bin/true", file);
    expect(Bun.spawnSync(["/usr/bin/codesign", "--force", "-s", "-", file]).exitCode).toBe(0);
    await verifyCodesign(file);
    appendFileSync(file, "tampered");
    await expect(verifyCodesign(file)).rejects.toThrow("doesn't verify after signing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the DMG's volume has room to spare: hdiutil's own APFS size can be too small", () => {
  // A --trim app of 70,784 KB that hdiutil left without room, every time.
  expect(dmgVolumeKB(70_784)).toBe(101_325);
  expect(dmgVolumeKB(0)).toBe(16_384);
});

test("entitlements: AOT builds drop JIT/W^X entitlements while keeping library validation and permissions", () => {
  const c = resolveConfig(tmpdir(), { appName: "App", identifier: "com.example.app", permissions: { camera: "Scan" } });
  const jit = entitlements(c);
  expect(jit["com.apple.security.cs.allow-jit"]).toBe(true);
  expect(jit["com.apple.security.cs.allow-unsigned-executable-memory"]).toBe(true);
  expect(jit["com.apple.security.cs.disable-executable-page-protection"]).toBe(true);
  expect(jit["com.apple.security.cs.disable-library-validation"]).toBe(true);
  expect(jit["com.apple.security.device.camera"]).toBe(true);

  const aot = entitlements(c, { aot: true });
  expect(aot["com.apple.security.cs.allow-jit"]).toBeUndefined();
  expect(aot["com.apple.security.cs.allow-unsigned-executable-memory"]).toBeUndefined();
  expect(aot["com.apple.security.cs.disable-executable-page-protection"]).toBeUndefined();
  expect(aot["com.apple.security.cs.disable-library-validation"]).toBe(true);
  expect(aot["com.apple.security.device.camera"]).toBe(true);
});

test("universalLinks: domains only, next to the services the config's own entitlements add", () => {
  const config = (universalLinks: string[], sign = {}) => resolveConfig(tmpdir(), { appName: "App", identifier: "com.example.app", universalLinks, sign });
  expect(associatedDomains(config(["app.example.com", "*.example.org", "dev.example.com?mode=developer"]))).toEqual([
    "applinks:app.example.com", "applinks:*.example.org", "applinks:dev.example.com?mode=developer",
  ]);
  const passkeys = { entitlements: { "com.apple.developer.associated-domains": ["webcredentials:example.com", "applinks:app.example.com"] } };
  expect(associatedDomains(config(["app.example.com"], passkeys))).toEqual(["webcredentials:example.com", "applinks:app.example.com"]);
  // Signed ad hoc, as here, macOS would kill an app that has it.
  expect(entitlements(config(["app.example.com"]))["com.apple.developer.associated-domains"]).toBeUndefined();
  for (const bad of ["https://app.example.com", "app.example.com/notes", "applinks:app.example.com", "localhost", "app.example.com:8080", ""])
    expect(() => config([bad])).toThrow("universalLinks takes domains");
});
