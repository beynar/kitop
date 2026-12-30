/**
 * End-to-end swap cycles in temp dirs. The real helper script runs; the "app"
 * is a fake executable (a shell script that writes its version to a marker
 * file when launched) or a fake .app bundle; the PID the helper waits for is a
 * short-lived `sleep`.
 */
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { chmod, cp, mkdir, readdir, rename, rm, symlink, utimes } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { createUpdater, type Staged, type UpdaterOptions } from "./index.ts";
import { renderPs1Helper, renderShHelper, shLaunch, windowsLauncher, type HelperPlan } from "./helper.ts";
import { writeState } from "./state.ts";
import { buildArtifact, makeKeys, serveStatic, signedManifest, tempDir, waitFor, writeFakeApp, writeFakeExe } from "./test-utils.ts";

setDefaultTimeout(30_000); // several real helpers in a row, on a slow machine

const cleanups: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const read = (p: string) => Bun.file(p).text();
const exists = (p: string) => Bun.file(p).exists();
const dirExists = async (p: string) => {
	try {
		await readdir(p);
		return true;
	} catch {
		return false;
	}
};

type Layout = "exe" | "app";

/** Version the relaunched fake app wrote to its marker file (waits for the detached relaunch). */
async function launchedVersion(marker: string): Promise<string> {
	return (await waitFor(async () => ((await exists(marker)) ? (await read(marker)).trim() : ""))) as string;
}

/** Installs v1, publishes v2, returns updaters for both versions sharing one data dir. */
async function scenario(layout: Layout, extra: Partial<UpdaterOptions> = {}) {
	const { dir, cleanup } = await tempDir("updater-apply-");
	cleanups.push(cleanup);
	const marker = join(dir, "launched.txt");
	const installDir = join(dir, layout === "app" ? "Applications" : "opt/myapp");
	const build = join(dir, "build");
	await mkdir(installDir, { recursive: true });
	await mkdir(build, { recursive: true });

	let installPath: string;
	let inputs: string[];
	let relaunchCommand: string[] | undefined;
	if (layout === "app") {
		const app = await writeFakeApp(installDir, "MyApp", "1.0.0", marker);
		installPath = join(app, "Contents", "MacOS", "MyApp");
		inputs = [await writeFakeApp(build, "MyApp", "2.0.0", marker)];
		// Real default is `open -n <App>.app`; run the bundle's binary directly so the test never involves LaunchServices.
		relaunchCommand = [installPath];
	} else {
		installPath = join(installDir, "myapp");
		await writeFakeExe(installPath, "1.0.0", marker);
		await Bun.write(join(installDir, "libnative.so"), "native-1");
		await writeFakeExe(join(build, "myapp"), "2.0.0", marker);
		await Bun.write(join(build, "libnative.so"), "native-2");
		await Bun.write(join(build, "resources.dat"), "added-in-2");
		inputs = ["myapp", "libnative.so", "resources.dat"].map((n) => join(build, n));
	}

	const keys = await makeKeys();
	const artifact = await buildArtifact(inputs, join(dir, "pub", "update.tar.zst"));
	const platform = layout === "app" ? "darwin" : "linux";
	const manifest = await signedManifest(keys.privateKey, {
		artifacts: { [`${platform}-arm64`]: { url: "update.tar.zst", sha256: artifact.sha256, size: artifact.size, format: "tar.zst" } },
	});
	const host = serveStatic({
		"/update.json": () => Response.json(manifest),
		"/update.tar.zst": () => new Response(Bun.file(artifact.path)),
	});
	cleanups.push(host.stop);

	const make = (currentVersion: string, more: Partial<UpdaterOptions> = {}) =>
		createUpdater({
			manifestUrl: `${host.base}/update.json`,
			publicKey: keys.publicKey,
			currentVersion,
			appName: "TestApp",
			dataDir: join(dir, "data"),
			platform,
			arch: "arm64",
			installPath,
			relaunchCommand,
			...extra,
			...more,
		});
	return { dir, marker, installDir, installPath, make, v1: make("1.0.0"), v2: make("2.0.0") };
}

/** check + download + apply with a dummy PID; resolves once the helper has exited. */
async function runUpdate(s: Awaited<ReturnType<typeof scenario>>, opts: { relaunch: boolean; beforeExit?: (staged: Staged) => Promise<void> }) {
	const info = (await s.v1.check())!;
	expect(info.version).toBe("2.0.0");
	const staged = await s.v1.download(info);
	const dummy = Bun.spawn(["sleep", "0.3"]);
	const handle = await s.v1.apply(staged, { relaunch: opts.relaunch, quit: false, waitForPid: dummy.pid });
	expect((await s.v1.status())?.phase).toBe("applying");
	await opts.beforeExit?.(staged);
	await dummy.exited;
	const code = await handle.exited!;
	return { code, staged, handle };
}

// The helper here is /bin/sh, as on macOS and Linux. Windows runs its PowerShell one for real: update-real.test.ts.
const sh = process.platform !== "win32";

describe.if(sh)("apply: bare executable + sibling files (Linux/Windows layout)", () => {
	test("waits for the PID, swaps, keeps .kitop-old, relaunches, then confirm() cleans up", async () => {
		const s = await scenario("exe");
		let sawOldWhileRunning = false;
		const { code, staged, handle } = await runUpdate(s, {
			relaunch: true,
			beforeExit: async () => {
				// The app is still "running": nothing may have been touched yet.
				sawOldWhileRunning = (await read(s.installPath)).includes("1.0.0") && !(await exists(`${s.installPath}.kitop-old`));
			},
		});
		expect(code).toBe(0);
		expect(sawOldWhileRunning).toBe(true);

		expect(await read(s.installPath)).toContain("2.0.0");
		expect(await read(`${s.installPath}.kitop-old`)).toContain("1.0.0");
		expect(await read(join(s.installDir, "libnative.so"))).toBe("native-2");
		expect(await read(join(s.installDir, "libnative.so.kitop-old"))).toBe("native-1");
		expect(await read(join(s.installDir, "resources.dat"))).toBe("added-in-2");
		expect((await launchedVersion(s.marker))).toBe("2.0.0");

		const state = (await s.v2.status())!;
		expect(state).toMatchObject({ phase: "applied", from: "1.0.0", to: "2.0.0", attempts: 0 });
		expect(await exists(handle.scriptPath)).toBe(false); // helper removed itself

		// New version starts healthy.
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		expect((await s.v2.status())!.attempts).toBe(1);
		await s.v2.confirm();
		expect(await s.v2.status()).toBeNull();
		expect(await exists(`${s.installPath}.kitop-old`)).toBe(false);
		expect(await exists(join(s.installDir, "libnative.so.kitop-old"))).toBe(false);
		expect(await dirExists(staged.stagingDir)).toBe(false);
		expect(await s.v2.check()).toBeNull();
	});

	test("rollback on Windows: a file held for a moment is moved once it's let go", async () => {
		const s = await scenario("exe");
		await runUpdate(s, { relaunch: false });
		const v2 = s.make("2.0.0", { platform: "win32" });
		expect(await v2.rollbackIfNeeded()).toBe(false);
		await chmod(s.installDir, 0o555); // EACCES, as Windows can say
		const [back] = await Promise.all([v2.rollbackIfNeeded(), Bun.sleep(300).then(() => chmod(s.installDir, 0o755))]);
		expect(back).toBe(true);
		expect(await read(s.installPath)).toContain("1.0.0");
		expect(await read(join(s.installDir, "libnative.so"))).toBe("native-1");
	});

	test("rollback: two unconfirmed starts restore the previous version", async () => {
		const s = await scenario("exe");
		const { code } = await runUpdate(s, { relaunch: false });
		expect(code).toBe(0);
		expect(await exists(s.marker)).toBe(false); // relaunch not requested

		expect(await s.v2.rollbackIfNeeded()).toBe(false); // 1st start, crashes before confirm()
		expect(await s.v2.rollbackIfNeeded()).toBe(true); // 2nd start -> rollback
		expect(await read(s.installPath)).toContain("1.0.0");
		expect(await read(join(s.installDir, "libnative.so"))).toBe("native-1");
		expect(await exists(join(s.installDir, "resources.dat"))).toBe(false); // file added by 2.0.0 removed
		expect(await exists(`${s.installPath}.kitop-old`)).toBe(false);
		expect(await exists(`${s.installPath}.kitop-bad`)).toBe(false);
		expect((await s.v1.status())).toMatchObject({ phase: "rolled-back", to: "2.0.0", attempts: 2 });

		// Back on 1.0.0: start + confirm keep the rolled-back marker so 2.0.0 isn't re-offered.
		expect(await s.v1.rollbackIfNeeded()).toBe(false);
		await s.v1.confirm();
		expect((await s.v1.status())?.phase).toBe("rolled-back");
		expect(await s.v1.check()).toBeNull();
	});

	test("restart() relaunches the installed app once the PID is gone (used after a rollback)", async () => {
		const s = await scenario("exe");
		const dummy = Bun.spawn(["sleep", "0.2"]);
		await s.v1.restart({ quit: false, waitForPid: dummy.pid });
		await Bun.sleep(50);
		expect(await exists(s.marker)).toBe(false); // still waiting
		await dummy.exited;
		expect(await launchedVersion(s.marker)).toBe("1.0.0");
	});

	test("swap failure restores the original files and records the failure", async () => {
		const s = await scenario("exe");
		const { code } = await runUpdate(s, {
			relaunch: true,
			// Sabotage: remove one staged file after apply() but before the app exits.
			beforeExit: (staged) => rm(join(staged.payloadDir, "resources.dat")),
		});
		expect(code).toBe(1);
		expect(await read(s.installPath)).toContain("1.0.0");
		expect(await read(join(s.installDir, "libnative.so"))).toBe("native-1");
		expect(await exists(`${s.installPath}.kitop-old`)).toBe(false);
		expect(await exists(join(s.installDir, "libnative.so.kitop-old"))).toBe(false);
		expect(await s.v1.status()).toMatchObject({ phase: "failed" });
		// Relaunched the restored old version.
		expect((await launchedVersion(s.marker))).toBe("1.0.0");
		expect(await read(join(s.dir, "data", "helper.log"))).toContain("restoring");
	});

	test("helper gives up (no swap) if the app does not exit in time", async () => {
		const s = await scenario("exe", { waitTimeoutSec: 1 });
		const staged = await s.v1.download((await s.v1.check())!);
		const dummy = Bun.spawn(["sleep", "30"]);
		cleanups.push(() => dummy.kill());
		const handle = await s.v1.apply(staged, { relaunch: false, quit: false, waitForPid: dummy.pid });
		expect(await handle.exited!).toBe(1);
		expect(await read(s.installPath)).toContain("1.0.0");
		expect(await s.v1.status()).toMatchObject({ phase: "failed", error: expect.stringContaining("timed out") });
	}, 10_000);

	test("unwritable install dir is refused before spawning anything", async () => {
		const s = await scenario("exe");
		const staged = await s.v1.download((await s.v1.check())!);
		await chmod(s.installDir, 0o555);
		cleanups.push(() => chmod(s.installDir, 0o755));
		expect((await s.v1.apply(staged, { quit: false }).catch((e) => e)).code).toBe("not_writable");
		expect(await s.v1.status()).toBeNull();
	});
});

// What the app tells the user after an update that didn't go through (host.update.failure).
describe.if(sh)("the last failure", () => {
	/** 1.0.0 is back: the helper couldn't move one of the files. */
	async function failedSwap(s: Awaited<ReturnType<typeof scenario>>) {
		await runUpdate(s, { relaunch: false, beforeExit: (staged) => rm(join(staged.payloadDir, "resources.dat")) });
		expect(await s.v1.rollbackIfNeeded()).toBe(false); // the launch counts, first
	}

	test("a failed swap: still there after confirm() and the next launches, until it's dismissed; 2.0.0 is offered again all along", async () => {
		const s = await scenario("exe");
		expect(await s.v1.failure()).toBeNull();
		await failedSwap(s);
		const failure = { version: "2.0.0", code: "swap_failed", message: expect.stringContaining("previous version restored"), date: expect.stringMatching(/^\d{4}-.*Z$/) };
		await s.v1.confirm(); // a page stayed up 5 s, and nobody had asked yet
		expect(await s.v1.status()).toBeNull();
		expect(await s.v1.failure()).toEqual(failure);
		expect((await s.v1.check())?.version).toBe("2.0.0");

		// The next launch.
		await s.v1.rollbackIfNeeded();
		await s.v1.confirm();
		expect(await s.v1.failure()).toEqual(failure);

		await s.v1.dismissFailure();
		expect(await s.v1.failure()).toBeNull();
		await s.v1.rollbackIfNeeded();
		await s.v1.confirm();
		expect(await s.v1.failure()).toBeNull();
		expect((await s.v1.check())?.version).toBe("2.0.0");
	});

	test("dismissed before the launch is confirmed: it doesn't come back from state.json", async () => {
		const s = await scenario("exe");
		await failedSwap(s);
		await s.v1.dismissFailure();
		expect(await s.v1.failure()).toBeNull();
		expect((await s.v1.status())?.phase).toBe("failed");
		await s.v1.confirm();
		expect(await s.v1.failure()).toBeNull();
	});

	test("a rollback: dismissed for good, and that version is still skipped", async () => {
		const s = await scenario("exe");
		await runUpdate(s, { relaunch: false });
		await s.v2.rollbackIfNeeded();
		expect(await s.v2.rollbackIfNeeded()).toBe(true);
		await s.v1.rollbackIfNeeded();
		await s.v1.confirm();
		expect(await s.v1.failure()).toMatchObject({ version: "2.0.0", code: "rolled_back", message: expect.stringContaining("restored 1.0.0") });
		await s.v1.dismissFailure();
		for (let launch = 0; launch < 2; launch++) {
			await s.v1.rollbackIfNeeded();
			await s.v1.confirm();
			expect(await s.v1.failure()).toBeNull();
			expect(await s.v1.check()).toBeNull();
		}
	});

	test("an update that then succeeds ends it, and so does that version installed by hand", async () => {
		const s = await scenario("exe");
		await failedSwap(s);
		expect(await s.v2.failure()).toBeNull(); // 2.0.0 runs, whoever installed it
		expect(await s.v1.failure()).not.toBeNull();
		await runUpdate(s, { relaunch: false });
		expect(await s.v1.failure()).not.toBeNull(); // nothing has succeeded yet
		await s.v2.rollbackIfNeeded();
		expect(await s.v2.failure()).toBeNull();
		await s.v2.confirm();
		expect(await exists(join(s.dir, "data", "failure.json"))).toBe(false);
	});

	test("confirming a version doesn't forget the failure of a newer one", async () => {
		const s = await scenario("exe");
		await runUpdate(s, { relaunch: false }); // 2.0.0, applied
		await s.v2.rollbackIfNeeded();
		const failure = { version: "3.0.0", code: "swap_failed", message: "no space left", date: "2026-12-23T00:00:00.000Z" };
		await Bun.write(join(s.dir, "data", "failure.json"), JSON.stringify(failure));
		await s.v2.confirm();
		expect(await s.v2.status()).toBeNull();
		expect(await s.v2.failure()).toEqual(failure as never);
	});

	/** 2.0.0 didn't start properly twice, and what it replaced is gone: it's still what runs. */
	async function failedRollback(s: Awaited<ReturnType<typeof scenario>>) {
		await runUpdate(s, { relaunch: false });
		await rm(`${s.installPath}.kitop-old`);
		await s.v2.rollbackIfNeeded();
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		expect(await read(s.installPath)).toContain("2.0.0");
	}

	test("a rollback that fails: the version still running says so, until it's dismissed", async () => {
		const s = await scenario("exe");
		await failedRollback(s);
		const failure = { version: "2.0.0", code: "rollback_failed", message: expect.stringContaining("no backup of 1.0.0") };
		expect(await s.v2.failure()).toMatchObject(failure);
		await s.v2.rollbackIfNeeded(); // it never gets as far as confirm(): the next launch says it too
		expect(await s.v2.failure()).toMatchObject(failure);
		await s.v2.dismissFailure();
		expect(await s.v2.failure()).toBeNull();
		await s.v2.rollbackIfNeeded();
		expect(await s.v2.failure()).toBeNull();
	});

	test("a rollback that fails, then a healthy start: nothing left to say", async () => {
		for (const asked of [true, false]) {
			const s = await scenario("exe");
			await failedRollback(s);
			if (asked) expect(await s.v2.failure()).not.toBeNull();
			await s.v2.confirm();
			expect(await s.v2.failure()).toBeNull();
			expect(await exists(join(s.dir, "data", "failure.json"))).toBe(false);
			expect(await s.v2.status()).toBeNull();
		}
	});

	test("the app that didn't quit in time, and a helper that never finished, have their own codes", async () => {
		const s = await scenario("exe", { waitTimeoutSec: 1 });
		const staged = await s.v1.download((await s.v1.check())!);
		const dummy = Bun.spawn(["sleep", "30"]);
		cleanups.push(() => dummy.kill());
		const handle = await s.v1.apply(staged, { quit: false, waitForPid: dummy.pid });
		await handle.exited;
		expect(await s.v1.failure()).toMatchObject({ version: "2.0.0", code: "quit_timeout" });

		const statePath = join(s.dir, "data", "state.json");
		const { recorded, code, error, ...state } = JSON.parse(await read(statePath));
		await Bun.write(statePath, JSON.stringify({ ...state, phase: "applying", updatedAt: "2026-01-01T00:00:00.000Z" }));
		await s.v1.rollbackIfNeeded();
		expect(await s.v1.failure()).toMatchObject({ version: "2.0.0", code: "helper_stopped" });
	}, 10_000);

	test("several windows asking at once get the same answer", async () => {
		const s = await scenario("exe");
		await failedSwap(s);
		const answers = await Promise.all(Array.from({ length: 8 }, () => s.v1.failure()));
		expect(answers.map((f) => f?.code)).toEqual(Array(8).fill("swap_failed"));
	});

	test("trying again right after a failure: confirm() leaves the new download alone", async () => {
		const s = await scenario("exe");
		await failedSwap(s);
		const staged = await s.v1.download((await s.v1.check())!);
		await s.v1.confirm(); // 5 s after the page, whatever the user is doing
		expect(await read(join(staged.payloadDir, "resources.dat"))).toBe("added-in-2");
	});
});

// 2.0.0 is confirmed 5 s after its page, or as it quits, and nothing stops an install meanwhile.
describe.if(sh)("confirm() while the next update is applied", () => {
	const orders = ["confirm first", "apply first", "another process applies"] as const;
	async function confirming(order: (typeof orders)[number]) {
		const s = await scenario("exe");
		const { staged } = await runUpdate(s, { relaunch: false });
		await s.v2.rollbackIfNeeded();
		// A backup and a staging folder that take a while to delete.
		for (const dir of [`${s.installPath}.kitop-old`, staged.stagingDir]) {
			await rm(dir, { recursive: true });
			for (let i = 0; i < 600; i++) await Bun.write(join(dir, `${i % 10}`, `${i}`), "");
		}
		const payloadDir = join(s.dir, "data", "staging", "3.0.0", "payload");
		await writeFakeExe(join(payloadDir, "myapp"), "3.0.0", s.marker);
		const next = { ...staged, info: { ...staged.info, version: "3.0.0" }, stagingDir: join(payloadDir, ".."), payloadDir, entries: ["myapp"] };
		const app = Bun.spawn(["sleep", "60"]);
		cleanups.push(() => app.kill());
		const apply = () => (order === "another process applies" ? s.make("2.0.0") : s.v2).apply(next, { relaunch: false, quit: false, waitForPid: app.pid });
		const [handle] = order === "apply first" ? await Promise.all([apply(), s.v2.confirm()]) : await Promise.all([s.v2.confirm(), apply()]).then(([, handle]) => [handle]);
		return { ...s, app, handle: handle!, staged };
	}

	for (const order of orders) {
		test(`${order}: 3.0.0 keeps its helper and its state, and is installed`, async () => {
			const s = await confirming(order);
			expect(await s.v2.status()).toMatchObject({ phase: "applying", from: "2.0.0", to: "3.0.0" });
			expect(await exists(s.handle.scriptPath)).toBe(true);
			s.app.kill();
			expect(await s.handle.exited!).toBe(0);
			expect(await read(s.installPath)).toContain("3.0.0");
			expect(await read(`${s.installPath}.kitop-old`)).toContain("2.0.0");
			expect(await s.v2.status()).toMatchObject({ phase: "applied", to: "3.0.0" });
		}, 20_000);
	}

	test("quitting for the update confirms the version that quits: neither waits for the other", async () => {
		const s = await scenario("exe");
		const staged = await s.v1.download((await s.v1.check())!);
		const app = Bun.spawn(["sleep", "60"]);
		cleanups.push(() => app.kill());
		let quit = false;
		const v1 = createUpdater({ manifestUrl: "https://example.com/update.json", publicKey: "AAAA", currentVersion: "1.0.0", appName: "TestApp", dataDir: s.v1.dataDir, platform: "linux", arch: "arm64", installPath: s.installPath, quit: async () => (await v1.confirm(), (quit = true)) });
		await v1.apply(staged, { waitForPid: app.pid });
		expect(quit).toBe(true);
		expect(await v1.status()).toMatchObject({ phase: "applying", to: "2.0.0" });
	});
});

// The machine can stop at any point. A fake `mv` ends the helper right after one of its calls.
describe.if(sh)("opened while the helper is at its files", () => {
	/** The app quits after `ms`; meanwhile the user opens it again, which is its previous version. */
	async function reopened(relaunch: boolean, { ms = 300, layout = "exe" as Layout, beforeExit = async (_: Staged) => {}, mv = "" } = {}) {
		const s = await scenario(layout);
		const staged = await s.v1.download((await s.v1.check())!);
		const quits = Bun.spawn(["sleep", String(ms / 1000)]);
		const handle = await s.v1.apply(staged, { relaunch, quit: false, waitForPid: quits.pid, dryRun: !!mv });
		if (mv) {
			// The same helper, with this in front of each `mv`.
			await Bun.write(join(s.dir, "bin/mv"), `#!/bin/sh\n${mv}\nexec /bin/mv "$@"\n`);
			await chmod(join(s.dir, "bin/mv"), 0o755);
			const state = JSON.parse(/^printf '%s\\n' '(.*)' > "\$STATE\.next"/m.exec(await read(handle.scriptPath))![1]!);
			await writeState(join(s.dir, "data/state.json"), { ...state, phase: "applying" });
			handle.exited = Bun.spawn(handle.command, { env: { ...process.env, PATH: `${join(s.dir, "bin")}:${process.env.PATH}` } }).exited;
		}
		await beforeExit(staged);
		const second = Bun.spawn(["sleep", "30"]); // the process that gives way
		cleanups.push(() => second.kill());
		const log = spyOn(console, "log").mockImplementation(() => {});
		cleanups.push(() => log.mockRestore());
		const giveWay = (more = {}, version: "v1" | "v2" = "v1") => s[version].giveWay({ args: ["--from", "the user's"], waitForPid: second.pid, ...more });
		const launches = async () => ((await exists(`${s.marker}.all`)) ? (await read(`${s.marker}.all`)).trim().split("\n") : []);
		return { ...s, handle, second, giveWay, launches };
	}

	for (const layout of ["exe", "app"] as const)
		for (const relaunch of [false, true])
			test(`${layout}: it waits, then the new version opens in its place, once, with its arguments${relaunch ? ", though the helper was to open it" : ""}`, async () => {
				const s = await reopened(relaunch, { layout });
				await Bun.write(join(s.dir, "data", "relaunch.json"), "{}");
				expect(await s.giveWay()).toBe(true);
				expect(await read(s.installPath)).toContain("2.0.0");
				expect(await exists(join(s.dir, "data", "relaunch.json"))).toBe(false); // not where it was, behind the others: the user came for it
				await s.handle.exited;
				await Bun.sleep(300);
				expect(await s.launches()).toEqual([]); // not before the process it replaces is gone
				s.second.kill();
				await waitFor(async () => (await s.launches()).length);
				await Bun.sleep(300);
				expect(await s.launches()).toEqual(["2.0.0 --from the user's"]);
				// Its launch is an ordinary one.
				expect(await s.v2.giveWay()).toBe(false);
				expect(await s.v2.rollbackIfNeeded()).toBe(false);
				await s.v2.confirm();
				expect((await readdir(join(s.dir, "data"))).filter((name) => name.startsWith("state"))).toEqual([]);
			});

	test("the swap fails: it goes on, as the previous version, and the helper doesn't open another", async () => {
		const s = await reopened(true, { beforeExit: (staged) => rm(join(staged.payloadDir, "resources.dat")) });
		expect(await s.giveWay()).toBe(false);
		expect(await s.handle.exited).toBe(1);
		expect(await read(s.installPath)).toContain("1.0.0");
		await Bun.sleep(300);
		expect(await s.launches()).toEqual([]);
	});

	test("started from the old files right before they're replaced: the new version opens too. Later, it's a version put back by hand", async () => {
		const s = await reopened(false, { ms: 50 });
		await s.handle.exited;
		expect(await s.giveWay()).toBe(true);
		s.second.kill();
		await waitFor(async () => (await s.launches()).length);
		const before = new Date(Date.now() - 60_000);
		await utimes(join(s.dir, "data", "state.json"), before, before);
		expect(await s.giveWay()).toBe(false);
	});

	test("… and leaves it to the helper that has just opened it, unless it has something to say to it", async () => {
		const s = await reopened(true, { ms: 50 });
		await s.handle.exited;
		expect(await launchedVersion(s.marker)).toBe("2.0.0");
		expect(await s.giveWay({ args: [] })).toBe(true);
		expect(await s.giveWay()).toBe(true);
		expect(await s.giveWay({ args: [], single: true })).toBe(true); // it brings forward the one that's open
		s.second.kill();
		await waitFor(async () => (await s.launches()).length === 3);
		await Bun.sleep(300);
		expect((await s.launches()).sort()).toEqual(["2.0.0", "2.0.0", "2.0.0 --from the user's"]);
	});

	test("whichever comes first, the helper or that launch, one of them opens the app, and only one", async () => {
		const opened = await Promise.all(
			Array.from({ length: 24 }, async (_, i) => {
				const s = await reopened(true, { ms: 200 });
				s.second.kill();
				await Bun.sleep(150 + i * 12);
				const left = await s.giveWay({ args: [] });
				await s.handle.exited;
				await waitFor(async () => (await s.launches()).length);
				await Bun.sleep(200);
				return [left, await s.launches()];
			}),
		);
		expect(opened).toEqual(opened.map(() => [true, ["2.0.0"]]));
	}, 20_000);

	/** The helper takes its time before the last file, once the new executable is in place. */
	const slow = `case "$2" in *resources.dat.kitop-new) sleep 0.8;; esac`;
	const executableIn = (s: { installPath: string; installDir: string }) => waitFor(async () => (await read(s.installPath)).includes("2.0.0") && (await exists(join(s.installDir, "resources.dat.kitop-new"))));

	test("the new version, started before all of its files are there: it waits for them, and it's the one that stays", async () => {
		const s = await reopened(true, { ms: 50, mv: slow });
		await executableIn(s);
		expect(await s.giveWay({ atMostMs: 100 }, "v2")).toBe(false);
		expect(await exists(join(s.installDir, "resources.dat"))).toBe(true);
		await s.handle.exited;
		await Bun.sleep(300);
		expect(await s.launches()).toEqual([]);
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		expect(await s.v2.status()).toMatchObject({ phase: "applied", attempts: 1 });
	});

	test("… and gives way to the previous one when they can't all be", async () => {
		const s = await reopened(true, { ms: 50, mv: `${slow}\ncase "$2" in *resources.dat.kitop-new) exit 1;; esac` });
		await executableIn(s);
		expect(await s.giveWay({}, "v2")).toBe(true);
		s.second.kill();
		await waitFor(async () => (await s.launches()).length);
		await Bun.sleep(300);
		expect(await s.launches()).toEqual(["1.0.0 --from the user's"]);
		expect(await read(join(s.installDir, "libnative.so"))).toBe("native-1");
	});

	test("the previous version waits as long as its files are being replaced", async () => {
		const s = await reopened(false, { ms: 50, mv: `case "$2" in *myapp.kitop-new) sleep 0.8;; esac` });
		await Bun.sleep(300);
		expect(await s.giveWay({ atMostMs: 100 })).toBe(true);
		expect(await read(s.installPath)).toContain("2.0.0");
	});

	test("the helper is gone: nothing to wait for, and the version that opens does the rest", async () => {
		const s = await reopened(true, { ms: 50, mv: `case "$2" in *resources.dat.kitop-new) kill -9 $PPID; exit 1;; esac` });
		await s.handle.exited;
		const at = Date.now();
		expect(await s.giveWay({}, "v2")).toBe(false);
		expect(Date.now() - at).toBeLessThan(1000);
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		expect(await exists(join(s.installDir, "resources.dat"))).toBe(true);
	});

	test("the one that quits is still there: it opens all the same, and the helper opens the new version as it was asked to", async () => {
		const s = await reopened(true, { ms: 1500 });
		expect(await s.giveWay({ atMostMs: 300 })).toBe(false);
		await s.handle.exited;
		expect(await launchedVersion(s.marker)).toBe("2.0.0");
	});

	test("one app at a time: it's the system that waits for the one that's still there, then it looks again", async () => {
		const s = await reopened(false, { ms: 600 });
		const at = Date.now();
		expect(await s.giveWay({ single: true })).toBe(false);
		expect(Date.now() - at).toBeLessThan(200);
		await Bun.sleep(700);
		expect(await s.giveWay({ single: true })).toBe(true);
		s.second.kill();
		await waitFor(async () => (await s.launches()).length);
		expect(await s.launches()).toEqual(["2.0.0 --from the user's"]);
	});

	test("the new version, opened by the user right before the helper opens it: the helper doesn't, and it isn't taken for a start that failed", async () => {
		const s = await scenario("exe");
		await runUpdate(s, { relaunch: false });
		const path = join(s.dir, "data/state.json");
		await writeState(path, { ...(await s.v2.status())!, relaunches: true }); // as if the helper were at that point
		await Bun.write(join(s.dir, "data", "relaunch.json"), "{}");
		expect(await s.v2.giveWay()).toBe(false);
		expect(await read(`${path}.open`)).toBe(String(process.pid));
		expect(await exists(join(s.dir, "data", "relaunch.json"))).toBe(false);
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		// Another copy, with the first still there: a running process that isn't this one.
		const first = Bun.spawn(["sleep", "30"]);
		cleanups.push(() => first.kill());
		await writeState(path, { ...(await s.v2.status())!, launch: first.pid });
		for (let i = 0; i < 3; i++) expect(await s.v2.rollbackIfNeeded()).toBe(false);
		expect(await s.v2.status()).toMatchObject({ phase: "applied", attempts: 1 });
		first.kill();
		await first.exited;
		expect(await s.v2.rollbackIfNeeded()).toBe(true);
		expect(await read(s.installPath)).toContain("1.0.0");
	});

	test("whoever had claimed it is gone without opening anything: the other one does, the helper or a launch", async () => {
		const gone = Bun.spawn(["true"]);
		await gone.exited;
		// The helper, after a launch that was killed.
		const s = await reopened(true, { ms: 300 });
		await Bun.write(join(s.dir, "data/state.json.open"), String(gone.pid));
		await s.handle.exited;
		expect(await launchedVersion(s.marker)).toBe("2.0.0");
		expect((await read(join(s.dir, "data/state.json.open"))).trim()).toBe("opened");
		// A launch, after a helper that was killed.
		await Bun.write(join(s.dir, "data/state.json.open"), String(gone.pid));
		expect(await s.giveWay({ args: [] })).toBe(true);
		s.second.kill();
		await waitFor(async () => (await s.launches()).length === 2);
	});

	test("a helper that takes longer than it waits for the app: it's still waited for. Its number, taken by another process, isn't", async () => {
		const s = await reopened(false, { ms: 50, mv: `case "$2" in *myapp.kitop-new) sleep 0.8;; esac` });
		await Bun.sleep(300);
		const path = join(s.dir, "data/state.json");
		const late = s.make("1.0.0", { waitTimeoutSec: -60 }); // its time is already over
		const other = Bun.spawn(["sleep", "30"]);
		cleanups.push(() => other.kill());
		const pid = await read(`${path}.pid`);
		await Bun.write(`${path}.pid`, String(other.pid));
		expect(await late.giveWay({ args: [], waitForPid: s.second.pid })).toBe(false);
		await rm(`${path}.open`);
		await Bun.write(`${path}.pid`, pid);
		expect(await late.giveWay({ args: [], waitForPid: s.second.pid })).toBe(true);
		expect(await read(s.installPath)).toContain("2.0.0");
	});

	test("the number of the app that has quit is another process's: its files aren't whole for that", async () => {
		const s = await reopened(true, { ms: 50, mv: slow });
		await executableIn(s);
		const path = join(s.dir, "data/state.json");
		await writeState(path, { ...(await s.v2.status())!, waitsFor: s.second.pid });
		expect(await s.giveWay({ single: true }, "v2")).toBe(false);
		expect(await exists(join(s.installDir, "resources.dat"))).toBe(true);
	});

	test("the helper stopped half way and the app is opened twice: one launch does the rest, the other waits for it", async () => {
		const s = await reopened(true, { ms: 50, mv: `case "$2" in *resources.dat.kitop-new) kill -9 $PPID; exit 1;; esac` });
		await s.handle.exited;
		const first = Bun.spawn(["sleep", "30"]); // the one at it
		cleanups.push(() => first.kill());
		const claim = join(s.dir, "data/state.json.open");
		await Bun.write(claim, String(first.pid));
		const second = s.giveWay({ args: [] }, "v2");
		await Bun.sleep(300);
		expect(await exists(join(s.installDir, "resources.dat"))).toBe(false);
		// It dies too: the second one takes over.
		first.kill();
		expect(await second).toBe(false);
		expect(await read(claim)).toBe(String(process.pid));
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		expect(await exists(join(s.installDir, "resources.dat"))).toBe(true);
	});

	test("no update, or another version's: nothing to wait for", async () => {
		const s = await scenario("exe");
		expect(await s.v1.giveWay()).toBe(false);
		await runUpdate(s, { relaunch: false });
		expect(await s.v2.giveWay()).toBe(false);
	});
});

describe.if(sh)("a helper that stops half way", () => {
	/** What a script that dies after its nth `mv` leaves, for each n until one gets to its end. */
	async function* stops(layout: Layout) {
		const s = await scenario(layout);
		const staged = await s.v1.download((await s.v1.check())!);
		const { command } = await s.v1.apply(staged, { dryRun: true, waitForPid: 99_999_999 });
		const bin = join(s.dir, "bin");
		const before = join(s.dir, "before");
		for (const dir of [s.installDir, staged.payloadDir]) await cp(dir, join(before, dir), { recursive: true });
		for (let n = 1; ; n++) {
			await rm(join(s.dir, "calls"), { force: true });
			for (const dir of [s.installDir, staged.payloadDir]) {
				await rm(dir, { recursive: true, force: true });
				await cp(join(before, dir), dir, { recursive: true });
			}
			await Bun.write(join(bin, "mv"), `#!/bin/sh\n/bin/mv "$@" || exit 1\necho >>'${s.dir}/calls'\n[ "$(wc -l <'${s.dir}/calls')" -lt ${n} ] || kill -9 $PPID\n`);
			await chmod(join(bin, "mv"), 0o755);
			const code = await Bun.spawn(command, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).exited;
			if (code === 0) return;
			yield s;
		}
	}
	const versionOf = async (file: string) => ((await exists(file)) ? /echo (\S+)/.exec(await read(file))![1] : null);

	test("a file is never missing: it's the old one or the new one", async () => {
		const seen: unknown[] = [];
		for await (const s of stops("exe")) {
			const version = await versionOf(s.installPath);
			seen.push(version);
			if (version === "2.0.0") expect(await versionOf(`${s.installPath}.kitop-old`)).toBe("1.0.0");
			// Not one of them is replaced before all of the new ones are there.
			if (version === "1.0.0" && !(await exists(join(s.installDir, "resources.dat.kitop-new")))) expect(await exists(join(s.installDir, "libnative.so.kitop-old"))).toBe(false);
		}
		expect(new Set(seen)).toEqual(new Set(["1.0.0", "2.0.0"]));
	});

	test("a bundle is missing for one instant, between two renames, with the old one and the new one whole next to its place", async () => {
		const seen: unknown[] = [];
		for await (const s of stops("app")) {
			const app = join(s.installDir, "MyApp.app");
			const at = (path: string) => versionOf(join(path, "Contents/MacOS/MyApp"));
			seen.push([await at(app), await at(`${app}.kitop-old`), await at(`${app}.kitop-new`)]);
		}
		expect(seen).toEqual([
			["1.0.0", null, "2.0.0"],
			[null, "1.0.0", "2.0.0"],
			["2.0.0", "1.0.0", null],
			["2.0.0", "1.0.0", null], // the state is in place
		]);
	});

	for (const layout of ["exe", "app"] as const) {
		test(`${layout}: stopped once the new version is in place, before that's written down, its starts count all the same`, async () => {
			for await (const s of stops(layout)) {
				const applied = join(s.dir, "data/state.json.next");
				const app = layout === "app" ? join(s.installDir, "MyApp.app/Contents/MacOS/MyApp") : s.installPath;
				if (!(await exists(applied)) || (await readdir(s.installDir)).some((name) => name.endsWith(".kitop-new"))) continue;
				expect(await versionOf(app)).toBe("2.0.0");
				await Bun.write(join(s.dir, "data/state.json"), JSON.stringify({ ...JSON.parse(await read(applied)), phase: "applying" })); // as before the helper
				expect(await s.v2.rollbackIfNeeded()).toBe(false);
				expect(await s.v2.rollbackIfNeeded()).toBe(true);
				expect(await versionOf(app)).toBe("1.0.0");
				expect(await s.v1.failure()).toMatchObject({ version: "2.0.0", code: "rolled_back" });
				return;
			}
			throw new Error("it never stopped there");
		});
	}

	// On Windows a file takes two renames, and the executable can come before the others.
	const LEFT = ["a new file", "a missing file", "a file of the previous version"] as const;
	/** 2.0.0's executable is in place, and this is what the helper hadn't come to. */
	async function* executableOnly() {
		for (const left of LEFT)
			for await (const s of stops("exe")) {
				const at = (name: string) => join(s.installDir, name);
				if ((await versionOf(s.installPath)) !== "2.0.0" || !(await exists(at("resources.dat.kitop-new")))) continue;
				if (left !== LEFT[0]) await rename(at("libnative.so"), at("libnative.so.kitop-new"));
				if (left === LEFT[2]) await rename(at("libnative.so.kitop-old"), at("libnative.so"));
				const next = join(s.dir, "data/state.json.next");
				/** As before the helper, or while it's at it: it hasn't stopped. */
				const started = async (updatedAt: string) => {
					await Bun.write(join(s.dir, "data/state.json.pid"), String(process.pid));
					const state = JSON.stringify({ ...JSON.parse(await read(next)), updatedAt });
					await Bun.write(next, state);
					await Bun.write(join(s.dir, "data/state.json"), JSON.stringify({ ...JSON.parse(state), phase: "applying" }));
				};
				yield { ...s, left, next, at, started, names: async () => (await readdir(s.installDir)).sort() };
				break;
			}
	}

	test("stopped between two files, with the new executable in place: its first start does the rest, and confirms it whole", async () => {
		const seen: string[] = [];
		for await (const s of executableOnly()) {
			seen.push(s.left);
			const names = await s.names();
			await s.started(new Date().toISOString()); // the helper can still be at it
			expect(await s.v2.rollbackIfNeeded()).toBe(false);
			await s.v2.confirm();
			expect(await s.names()).toEqual(names);
			await s.started("2026-01-01T00:00:00.000Z");
			expect(await s.v2.rollbackIfNeeded()).toBe(false);
			expect(await s.v2.status()).toMatchObject({ phase: "applied", to: "2.0.0", attempts: 1 });
			await s.v2.confirm();
			expect(await s.names()).toEqual(["libnative.so", "myapp", "resources.dat"]);
			expect(await read(s.at("libnative.so"))).toBe("native-2");
			expect(await read(s.at("resources.dat"))).toBe("added-in-2");
			expect(await s.v2.failure()).toBeNull();
		}
		expect(seen).toEqual([...LEFT]);
	});

	test("…and when it doesn't start healthily, the whole previous version is back", async () => {
		for await (const s of executableOnly()) {
			await s.started("2026-01-01T00:00:00.000Z");
			expect(await s.v2.rollbackIfNeeded()).toBe(false);
			expect(await s.v2.rollbackIfNeeded()).toBe(true);
			expect([await versionOf(s.installPath), await read(s.at("libnative.so"))]).toEqual(["1.0.0", "native-1"]);
		}
	});

	/** Everything of the previous version, nothing of the new one, and it's said. */
	const isBack = async (s: Awaited<ReturnType<typeof scenario>> & { at: (name: string) => string; names: () => Promise<string[]> }) => {
		expect(await s.v2.status()).toMatchObject({ phase: "failed", code: "helper_stopped" });
		expect([await versionOf(s.installPath), await read(s.at("libnative.so"))]).toEqual(["1.0.0", "native-1"]);
		expect(await s.v1.rollbackIfNeeded()).toBe(false);
		await s.v1.confirm();
		expect(await s.names()).toEqual(["libnative.so", "myapp"]);
		expect(await s.v1.failure()).toMatchObject({ version: "2.0.0", code: "helper_stopped" });
		expect((await s.v1.check())?.version).toBe("2.0.0");
	};

	test("…when the rest can't be done, the whole previous version comes back at once", async () => {
		for await (const s of executableOnly()) {
			await s.started("2026-01-01T00:00:00.000Z");
			await rm(s.at("resources.dat.kitop-new")); // an antivirus, for one
			expect(await s.v2.rollbackIfNeeded()).toBe(true);
			await isBack(s);
		}
	});

	test("…nor without the helper's word that its files are whole", async () => {
		for await (const s of executableOnly()) {
			await s.started("2026-01-01T00:00:00.000Z");
			await rm(s.next);
			expect(await s.v2.rollbackIfNeeded()).toBe(true);
			await isBack(s);
		}
	});

	test("…from a helper of before 0.1.6, that moved each file straight to its place", async () => {
		for await (const s of executableOnly()) {
			await s.started("2026-01-01T00:00:00.000Z");
			const file = join(s.dir, "data/state.json"), state = JSON.parse(await read(file));
			for (const m of state.moves) {
				if (await exists(m.via)) await rename(m.via, m.src);
				delete m.via;
			}
			await rm(s.next);
			await Bun.write(file, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }));
			expect(await s.v2.rollbackIfNeeded()).toBe(false);
			expect((await s.v2.status())?.phase).toBe("applying"); // it can still be at it
			await Bun.write(file, JSON.stringify(state));
			expect(await s.v2.rollbackIfNeeded()).toBe(true);
			await isBack(s);
		}
	});

	test("…and the previous executable, when it's the one that opens, puts back what had been replaced", async () => {
		for await (const s of executableOnly()) {
			await s.started("2026-01-01T00:00:00.000Z");
			await rename(s.installPath, `${s.installPath}.kitop-new`);
			await rename(`${s.installPath}.kitop-old`, s.installPath);
			expect(await s.v1.rollbackIfNeeded()).toBe(false);
			await isBack(s);
		}
	});

	test("the machine has started since: no need to wait for a helper that can't be there", async () => {
		for await (const s of executableOnly()) {
			await s.started(new Date(Date.now() - 20_000).toISOString());
			using uptime = spyOn(os, "uptime").mockReturnValue(30);
			expect(await s.v2.rollbackIfNeeded()).toBe(false);
			expect((await s.v2.status())?.phase).toBe("applying");
			uptime.mockReturnValue(10);
			expect(await s.v2.rollbackIfNeeded()).toBe(false);
			expect((await s.v2.status())?.phase).toBe("applied");
			expect(await s.v2.rollbackIfNeeded()).toBe(true);
			return;
		}
	});

	test("installed by hand after a helper that never got to its renames: left as it is", async () => {
		const s = await scenario("exe");
		await s.v1.apply(await s.v1.download((await s.v1.check())!), { quit: false, waitForPid: process.pid }).then((h) => process.kill(h.pid!, "SIGKILL"));
		const file = join(s.dir, "data/state.json");
		await Bun.write(file, JSON.stringify({ ...JSON.parse(await read(file)), updatedAt: "2026-01-01T00:00:00.000Z" }));
		await Bun.write(join(s.installDir, "libnative.so"), "by hand");
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		await s.v2.confirm();
		expect(await read(join(s.installDir, "libnative.so"))).toBe("by hand");
		expect(await s.v2.failure()).toBeNull();
	});
});

describe.if(sh)("the state can't be written", () => {
	// Were it only logged, the new version would run with nothing to count its starts, and never be rolled back.
	for (const layout of ["exe", "app"] as const) {
		test(`${layout}: the previous version is put back, and it's the one that opens`, async () => {
			const s = await scenario(layout);
			const staged = await s.v1.download((await s.v1.check())!);
			const { command } = await s.v1.apply(staged, { dryRun: true, relaunch: true, waitForPid: 99_999_999 });
			const bin = join(s.dir, "bin");
			await Bun.write(join(bin, "mv"), `#!/bin/sh\ncase "$*" in *state.json) exit 1;; esac\nexec /bin/mv "$@"\n`);
			await chmod(join(bin, "mv"), 0o755);
			expect(await Bun.spawn(command, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } }).exited).toBe(1);
			expect(await launchedVersion(s.marker)).toBe("1.0.0");
			expect(await read(s.installPath)).toContain("1.0.0");
			const left = (await readdir(s.installDir)).sort();
			expect(left).toEqual(layout === "app" ? ["MyApp.app"] : ["libnative.so", "myapp"]);
		});
	}

	// Writes there answer "no space left on device".
	test.if(process.platform === "linux")("a full disk: nothing has moved when it's noticed", async () => {
		const s = await scenario("exe");
		const { code } = await runUpdate(s, {
			relaunch: true,
			beforeExit: async () => {
				for (const name of ["state.json.tmp", "state.json.next"]) await symlink("/dev/full", join(s.dir, "data", name));
			},
		});
		expect(code).toBe(1);
		expect(await launchedVersion(s.marker)).toBe("1.0.0");
		expect((await readdir(s.installDir)).sort()).toEqual(["libnative.so", "myapp"]);
	});
});

describe.if(sh)("apply: macOS .app bundle", () => {
	test("swaps <App>.app -> <App>.app.kitop-old, relaunches, confirm() deletes .kitop-old", async () => {
		const s = await scenario("app");
		const app = join(s.installDir, "MyApp.app");
		const { code, handle } = await runUpdate(s, { relaunch: true });
		expect(code).toBe(0);
		expect(handle.moves).toEqual([
			{ src: expect.stringContaining("payload/MyApp.app"), dest: app, backup: `${app}.kitop-old`, existed: true, via: `${app}.kitop-new` },
		]);
		expect(await read(join(app, "Contents", "Info.plist"))).toContain("2.0.0");
		expect(await read(join(`${app}.kitop-old`, "Contents", "MacOS", "MyApp"))).toContain("1.0.0");
		expect((await launchedVersion(s.marker))).toBe("2.0.0");
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		await s.v2.confirm();
		expect(await dirExists(`${app}.kitop-old`)).toBe(false);
		expect(await s.v2.status()).toBeNull();
	});

	test("rollback restores the old bundle", async () => {
		const s = await scenario("app");
		const app = join(s.installDir, "MyApp.app");
		expect((await runUpdate(s, { relaunch: false })).code).toBe(0);
		expect(await s.v2.rollbackIfNeeded()).toBe(false);
		expect(await s.v2.rollbackIfNeeded()).toBe(true);
		expect(await read(join(app, "Contents", "Info.plist"))).toContain("1.0.0");
		expect(await dirExists(`${app}.kitop-old`)).toBe(false);
		expect(await dirExists(`${app}.kitop-bad`)).toBe(false);
	});

	test("archive with more than one top-level entry is rejected", async () => {
		const s = await scenario("app");
		const info = (await s.v1.check())!;
		const staged = await s.v1.download(info);
		await Bun.write(join(staged.payloadDir, "stray.txt"), "x");
		expect((await s.v1.apply({ ...staged, entries: ["MyApp.app", "stray.txt"] }, { quit: false }).catch((e) => e)).code).toBe("layout_invalid");
	});
});

test("on Windows the helper starts through a PowerShell that leaves it running", () => {
	const argv = windowsLauncher(["C:\\ps.exe", "-File", "C:\\Users\\Éric's Data\\apply.ps1"], "C:\\Apps\\My App");
	expect(argv.slice(0, 6)).toEqual(["C:\\ps.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"]);
	expect(argv[6]).toBe(`(Start-Process -PassThru -WindowStyle Hidden -FilePath 'C:\\ps.exe' -ArgumentList '-File', '"C:\\Users\\Éric''s Data\\apply.ps1"' -WorkingDirectory 'C:\\Apps\\My App').Id`);
});

describe("helper scripts", () => {
	const plan: HelperPlan = {
		waitPid: 4242,
		waitTimeoutSec: 60,
		moves: [{ src: "C:\\Users\\O'Brien\\AppData\\Local\\My App\\updates\\staging\\2.0.0\\payload\\myapp.exe", dest: "C:\\Users\\O'Brien\\Programs\\My App\\myapp.exe", backup: "C:\\Users\\O'Brien\\Programs\\My App\\myapp.exe.kitop-old", existed: true, via: "C:\\Users\\O'Brien\\Programs\\My App\\myapp.exe.kitop-new" }],
		statePath: "C:\\Users\\O'Brien\\AppData\\Local\\My App\\updates\\state.json",
		logPath: "C:\\Users\\O'Brien\\AppData\\Local\\My App\\updates\\helper.log",
		appliedJson: JSON.stringify({ phase: "applied", note: "it's" }),
		failedTimeoutJson: "{}",
		failedSwapJson: "{}",
		relaunch: ["C:\\Users\\O'Brien\\Programs\\My App\\myapp.exe"],
		relaunchCwd: "C:\\Users\\O'Brien\\Programs\\My App",
		claimPath: "C:\\Users\\O'Brien\\AppData\\Local\\My App\\updates\\state.json.open",
	};

	test("PowerShell helper (Windows) renders with escaped literals (not executed on this host)", () => {
		const ps1 = renderPs1Helper(plan);
		expect(ps1).toContain("$TargetPid = 4242");
		expect(ps1).toContain("Move-Retry 'C:\\Users\\O''Brien\\Programs\\My App\\myapp.exe' 'C:\\Users\\O''Brien\\Programs\\My App\\myapp.exe.kitop-old'");
		expect(ps1).toContain(`WriteAllText("$StatePath.next", '{"phase":"applied","note":"it''s"}')`);
		expect(ps1).toContain("Start-Process -FilePath 'C:\\Users\\O''Brien\\Programs\\My App\\myapp.exe' -WorkingDirectory");
		// No unescaped single quote inside any literal: every quote run has even length except the delimiters.
		expect(ps1.includes("O'Brien")).toBe(false);
	});

	test("PowerShell helper: every new file and the state are there before the first rename", () => {
		const move = (name: string) => ({ src: `S:\\${name}`, dest: `D:\\${name}`, backup: `D:\\${name}.kitop-old`, existed: true, via: `D:\\${name}.kitop-new` });
		const ps1 = renderPs1Helper({ ...plan, moves: [move("a.exe"), move("b.dll")] });
		const swap = ps1.slice(ps1.lastIndexOf("try {\n  # Everything"));
		const at = (text: string) => {
			expect(swap).toContain(text);
			return swap.indexOf(text);
		};
		const order = ["Remove-Path 'D:\\b.dll.kitop-old'", "Move-Retry 'S:\\a.exe' 'D:\\a.exe.kitop-new'", "Move-Retry 'S:\\b.dll' 'D:\\b.dll.kitop-new'", 'WriteAllText("$StatePath.next"', "Move-Retry 'D:\\a.exe' 'D:\\a.exe.kitop-old'", "Move-Retry 'D:\\a.exe.kitop-new' 'D:\\a.exe'", "Move-Retry 'D:\\b.dll' 'D:\\b.dll.kitop-old'", "Move-Retry 'D:\\b.dll.kitop-new' 'D:\\b.dll'", 'Put-State "$StatePath.next"', "} catch {"].map(at);
		expect(order).toEqual([...order].sort((a, b) => a - b));
	});

	test.if(sh)("the app comes back in front if nobody has touched the Mac since, and behind otherwise", async () => {
		const { dir, cleanup } = await tempDir("updater-front-");
		cleanups.push(cleanup);
		const opened = async (since: number) => {
			const out = join(dir, String(since));
			const to = (how: string) => ["/bin/sh", "-c", `echo ${how} > '${out}.tmp' && mv '${out}.tmp' '${out}'`];
			// As in the helper: under `cd … &&`, in a group of its own.
			expect(await Bun.spawn(["/bin/sh", "-c", `(cd / && { ${shLaunch(to("behind"), { since, argv: to("in front") })}; })`]).exited).toBe(0);
			for (let i = 0; i < 200 && !(await exists(out)); i++) await Bun.sleep(20);
			return (await read(out)).trim();
		};
		// Since 1970, someone has. Since a moment that's to come, nobody.
		expect(await opened(1000)).toBe("behind");
		expect(await opened(Date.now() + 3_600_000)).toBe(process.platform === "darwin" ? "in front" : "behind");
	});

	test.if(sh)("sh helper quotes hostile paths safely", async () => {
		const { dir, cleanup } = await tempDir("updater-quote-");
		cleanups.push(cleanup);
		const weird = join(dir, `it's $(touch pwned) "q" \`x\``);
		await mkdir(weird, { recursive: true });
		await Bun.write(join(weird, "new"), "2");
		await Bun.write(join(weird, "cur"), "1");
		const script = renderShHelper({
			...plan,
			waitPid: 999999,
			moves: [{ src: join(weird, "new"), dest: join(weird, "cur"), backup: join(weird, "cur.kitop-old"), existed: true, via: join(weird, "cur.kitop-new") }],
			statePath: join(weird, "state.json"),
			logPath: join(weird, "log"),
			claimPath: join(weird, "state.json.open"),
			relaunch: null,
			relaunchCwd: weird,
		});
		const scriptPath = join(dir, "h.sh");
		await Bun.write(scriptPath, script);
		const proc = Bun.spawn(["/bin/sh", scriptPath], { cwd: dir });
		expect(await proc.exited).toBe(0);
		expect(await read(join(weird, "cur"))).toBe("2");
		expect(await read(join(weird, "cur.kitop-old"))).toBe("1");
		expect(await exists(join(dir, "pwned"))).toBe(false);
		expect(JSON.parse(await read(join(weird, "state.json")))).toEqual({ phase: "applied", note: "it's" });
	});
});
