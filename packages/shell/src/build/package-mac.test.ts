import { expect, test } from "bun:test";
import { $ } from "bun";
import { appendFileSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig } from "../config.ts";
import { applicationIdentifier, parseProfile, profileProblem, type ProvisioningProfile, readProfile } from "./provisioning-profile.ts";
import { associatedDomains, dmgVolumeKB, entitlements, notarySubmit, restrictedEntitlements, verifyCodesign } from "./package.ts";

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
  for (const bad of ["https://app.example.com", "app.example.com/notes", "applinks:app.example.com", "localhost", "app.example.com:8080", "", "test.--", "app.-example.com", `${"a".repeat(64)}.com`, "10.0.0.1"])
    expect(() => config([bad])).toThrow("universalLinks takes domains");
  config(["xn--bcher-kva.example", `${"a".repeat(63)}.com`, "app.example.xn--p1ai"]);
});

const DOMAINS = "com.apple.developer.associated-domains", APS = "com.apple.developer.aps-environment", APP_ID = "com.apple.application-identifier";
const CERTIFICATE = "A".repeat(40);
const profile = (over: Partial<ProvisioningProfile> = {}, granted: Record<string, unknown> = {}): ProvisioningProfile => ({
  name: "App profile", expires: new Date("2044-01-01"), certificates: [CERTIFICATE],
  entitlements: { [APP_ID]: "ABCDE12345.com.example.app", "com.apple.developer.team-identifier": "TEAM123456", [DOMAINS]: "*", [APS]: "production", ...granted },
  ...over,
});

test("a provisioning profile: what macOS would refuse is said by the build", () => {
  const app = "com.example.app", now = new Date("2026-06-01");
  expect(profileProblem(profile(), app, CERTIFICATE.toLowerCase(), now)).toBeUndefined();
  expect(profileProblem(profile(), app, undefined, now)).toBeUndefined(); // the keychain doesn't list every certificate
  expect(profileProblem(profile({ expires: new Date("2026-05-31") }), app, CERTIFICATE, now)).toContain("expired on 2026-05-31");
  expect(profileProblem(profile(), "com.example.other", CERTIFICATE, now)).toContain("is for ABCDE12345.com.example.app, and this app is com.example.other");
  expect(profileProblem(profile({}, { [APP_ID]: undefined }), app, CERTIFICATE, now)).toContain("isn't for a Mac app");
  expect(profileProblem(profile(), app, "B".repeat(40), now)).toContain("doesn't go with the certificate");
  // A wildcard one signs the app with its own identifier.
  expect(applicationIdentifier(profile({}, { [APP_ID]: "ABCDE12345.*" }), app)).toBe("ABCDE12345.com.example.app");
  expect(applicationIdentifier(profile({}, { [APP_ID]: "ABCDE12345.com.example.*" }), app)).toBe("ABCDE12345.com.example.app");
  expect(applicationIdentifier(profile({}, { [APP_ID]: "ABCDE12345.com.other.*" }), app)).toBeUndefined();
  const parsed = parseProfile(`<dict><key>Name</key><string>P</string><key>DeveloperCertificates</key>\n<array>\n<data>\nYWJj\n</data><data>eA==</data>\n</array><key>ExpirationDate</key>\n<date>2027-12-23T13:27:11Z</date></dict>`, {});
  expect(parsed).toEqual({ name: "P", expires: new Date("2027-12-23T13:27:11Z"), entitlements: {}, certificates: ["A9993E364706816ABA3E25717850C26C9CD0D89D", "11F6AD8EC52A2984ABAAFD7C3B516503785C2072"] });
});

test.if(process.platform === "darwin")("for real: a signed profile is read, with the dates and the data that JSON doesn't have", async () => {
  const dir = mkdtempSync(join(tmpdir(), "kitop-profile-"));
  try {
    const sign = async (name: string, plist: string) => {
      await Bun.write(join(dir, `${name}.plist`), plist);
      await $`openssl smime -sign -nodetach -binary -outform DER -signer cert.pem -inkey key.pem -in ${name}.plist -out ${name}.provisionprofile`.cwd(dir).quiet();
      return join(dir, `${name}.provisionprofile`);
    };
    await $`openssl req -x509 -newkey rsa:2048 -nodes -subj /CN=kitop -days 2 -keyout key.pem -out cert.pem`.cwd(dir).quiet();
    const plist = (more: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Name</key><string>P</string><key>ExpirationDate</key><date>2027-12-23T13:27:11Z</date>
<key>DeveloperCertificates</key><array><data>YWJj</data></array>${more}</dict></plist>`;
    const granted = `<key>Entitlements</key><dict><key>${APP_ID}</key><string>ABCDE12345.com.example.app</string><key>${DOMAINS}</key><array><string>*</string></array><key>get-task-allow</key><false/></dict>`;
    expect(await readProfile(await sign("whole", plist(granted)), dir)).toEqual({
      name: "P", expires: new Date("2027-12-23T13:27:11Z"), certificates: ["A9993E364706816ABA3E25717850C26C9CD0D89D"],
      entitlements: { [APP_ID]: "ABCDE12345.com.example.app", [DOMAINS]: ["*"], "get-task-allow": false },
    });
    // Why it can't be read is said.
    await expect(readProfile(await sign("without", plist("")), dir)).rejects.toThrow(/without\.provisionprofile isn't a provisioning profile, or can't be read: .*Entitlements/);
    await expect(readProfile(join(dir, "whole.plist"), dir)).rejects.toThrow(/whole\.plist isn't a provisioning profile, or can't be read: \S/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restricted entitlements: only in a signed build, and as its profile allows them", async () => {
  const run = async (identity: string, over: Record<string, unknown>, read = profile()) => {
    const c = resolveConfig(tmpdir(), { appName: "App", identifier: "com.example.app", ...over });
    const ent = entitlements(c), warned: string[] = [];
    const file = await restrictedEntitlements(ent, c, { identity, certificate: CERTIFICATE, work: "", warn: (m) => warned.push(m), read: async () => read });
    return { file, warned, ent: Object.fromEntries(Object.entries(ent).filter(([key]) => !key.startsWith("com.apple.security."))) };
  };
  const signed = { provisioningProfile: "app.provisionprofile" }, links = { universalLinks: ["app.example.com"] };
  const own = { "com.apple.application-identifier": "ABCDE12345.com.example.app", "com.apple.developer.team-identifier": "TEAM123456" };
  // Ad hoc, macOS kills an app that has one, whatever its profile says.
  const adHoc = await run("-", { ...links, push: { apns: true }, sign: { ...signed, entitlements: { [DOMAINS]: ["webcredentials:example.com"], "com.apple.developer.kernel.increased-memory-limit": true, "keychain-access-groups": ["ABCDE12345.shared"] } } });
  expect(adHoc.ent).toEqual({});
  expect(adHoc.file).toBeUndefined();
  expect(adHoc.warned.length).toBe(3);
  expect(adHoc.warned[2]).toContain("sign.entitlements: com.apple.developer.kernel.increased-memory-limit, keychain-access-groups left out");
  expect((await run("-", {})).warned).toEqual([]);

  const ok = await run("Developer ID", { ...links, push: { apns: true }, sign: signed });
  expect(ok).toEqual({ file: expect.stringContaining("app.provisionprofile"), warned: [], ent: { ...own, [DOMAINS]: ["applinks:app.example.com"], [APS]: "production" } });
  await expect(run("Developer ID", links)).rejects.toThrow("universalLinks needs sign.provisioningProfile");
  await expect(run("Developer ID", { ...links, sign: signed }, profile({}, { [DOMAINS]: undefined }))).rejects.toThrow("no Associated Domains");
  await expect(run("Developer ID", { sign: signed }, profile({ expires: new Date(0) }))).rejects.toThrow("sign.provisioningProfile: the provisioning profile \"App profile\" expired");
  const byHand = { entitlements: { [DOMAINS]: ["webcredentials:example.com"] } };
  await expect(run("Developer ID", { sign: byHand })).rejects.toThrow("needs sign.provisioningProfile, or macOS won't open the app");
  await expect(run("Developer ID", { sign: { ...signed, ...byHand } }, profile({}, { [DOMAINS]: undefined }))).rejects.toThrow("isn't in the provisioning profile");
  expect((await run("Developer ID", { sign: { ...signed, ...byHand } })).warned).toEqual([]);
  const group = { entitlements: { "keychain-access-groups": ["ABCDE12345.shared"] } };
  expect((await run("Developer ID", { sign: group })).warned).toEqual([expect.stringContaining("keychain-access-groups needs sign.provisioningProfile")]);

  const apns = (environment: string) => ({ push: { apns: { environment } }, sign: signed });
  expect((await run("Developer ID", apns("production"))).ent[APS]).toBe("production");
  await expect(run("Developer ID", apns("development"))).rejects.toThrow('push.apns.environment is "development" and the provisioning profile\'s is "production"');
  await expect(run("Developer ID", { sign: { ...signed, entitlements: { [APS]: "development" } } })).rejects.toThrow("sign.entitlements: com.apple.developer.aps-environment is");
  // Without them in the profile, push notifications are off and the app opens.
  const off = await run("Developer ID", apns("production"), profile({}, { [APS]: undefined }));
  expect(off.ent[APS]).toBeUndefined();
  expect(off.warned.length).toBe(1);
});
