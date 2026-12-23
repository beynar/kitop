// The app's one install (install.ts): what it tells, who may stop it, and what a second call does.
// The first part drives a fake updater, step by step; the second a real one, against a local feed.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createTreePatch } from "./delta.ts";
import { sha256File } from "./download.ts";
import { UpdateError } from "./errors.ts";
import type { UpdateEvent, UpdateFailure, UpdateProgress } from "./events.ts";
import { createUpdater, type DownloadOptions, type Staged, type UpdateInfo } from "./index.ts";
import { createInstaller } from "./install.ts";
import { buildArtifact, chunkedResponse, makeKeys, serveStatic, signedManifest, tempDir, writeFakeApp } from "./test-utils.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const ARCHIVE = 1000;
const steps = (events: UpdateEvent[]) => events.map((e) => (e.progress ? `${e.progress.phase} ${e.progress.received}/${e.progress.total}${e.progress.patch ? " patch" : ""}` : e.error ? `error ${e.error.code}` : JSON.stringify(e)));

/** An updater whose download goes on when the test says so. */
function fake({ everyMs = 0, helperGoneMs = 60_000 } = {}) {
	const events: UpdateEvent[] = [];
	const count = { check: 0, download: 0, apply: 0, quit: 0 };
	let failure: UpdateFailure | null = null;
	let phase: string | null = null; // of state.json, that dismissing a failure leaves alone. null: it can't be read
	let current!: DownloadOptions & { finish: () => void; fail: (err: unknown) => void };
	const info = (version: string) => ({ version, currentVersion: "1.0.0", releasedAt: "2026-10-30T12:00:00.000Z", mandatory: false, artifact: { url: "https://x/a", format: "tar.zst", size: ARCHIVE } }) as unknown as UpdateInfo;
	let offered: string | null = "2.0.0";
	const installer = createInstaller({
		updater: {
			check: async () => (count.check++, offered ? info(offered) : null),
			download: (what, options = {}) =>
				new Promise<Staged>((resolve, reject) => {
					count.download++;
					current = { ...options, finish: () => resolve({ info: what } as Staged), fail: reject };
					options.signal?.addEventListener("abort", () => reject(new UpdateError("aborted", "download aborted")));
				}),
			apply: async () => (count.apply++, (phase = "applying"), {}) as never,
			status: async () => (phase && { phase }) as never,
			confirm: async () => void (failure = failure?.version === "1.0.0" ? null : failure),
			failure: async () => failure,
			dismissFailure: async () => void (failure = null),
		},
		publish: (event) => void events.push(event),
		quit: () => void count.quit++,
		everyMs,
		helperGoneMs,
	});
	const downloading = async () => {
		const before = count.download;
		for (let i = 0; i < 100 && count.download === before; i++) await Promise.resolve();
		expect(count.download).toBe(before + 1);
		return current;
	};
	return { installer, events, count, downloading, offer: (v: string | null) => (offered = v), fails: (f: UpdateFailure) => ((failure = f), (phase = "failed")), now: () => current, unreadable: () => (phase = null) };
}

describe("one install for the whole app", () => {
	test("downloading, verifying, installing: to the caller and to everyone, and status() says where it is", async () => {
		const f = fake();
		const seen: UpdateProgress[] = [];
		const done = f.installer.install({ onProgress: (p) => seen.push(p) });
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		d.onProgress!({ received: 250, total: ARCHIVE, fraction: 0.25 });
		expect((await f.installer.status()).progress).toEqual({ version: "2.0.0", phase: "downloading", received: 250, total: ARCHIVE, fraction: 0.25, patch: false });
		d.onProgress!({ received: ARCHIVE, total: ARCHIVE, fraction: 1 });
		d.onStep!({ phase: "verifying", patch: false, total: ARCHIVE });
		expect(f.count.apply).toBe(0);
		d.finish();
		await done;
		expect(steps(f.events)).toEqual(["downloading 0/1000", "downloading 250/1000", "downloading 1000/1000", "verifying 1000/1000", "installing 1000/1000"]);
		expect(f.events.map((e) => e.progress!)).toEqual(seen);
		expect(f.count.apply).toBe(1);
	});

	test("a second call joins the first: one download, both resolve, and it hears where it is at once", async () => {
		const f = fake();
		const first = f.installer.install();
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		d.onProgress!({ received: 400, total: ARCHIVE, fraction: 0.4 });
		await f.installer.check();
		const seen: number[] = [];
		const second = f.installer.install({ onProgress: (p) => seen.push(p.received) });
		expect(seen).toEqual([400]);
		d.finish();
		await Promise.all([first, second]);
		expect(f.count).toMatchObject({ download: 1, apply: 1 });
	});

	test("where it is is told to the one who joins, and to no one else", async () => {
		const f = fake();
		const first: number[] = [];
		const done = f.installer.install({ onProgress: (p) => first.push(p.received) });
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		d.onProgress!({ received: 400, total: ARCHIVE, fraction: 0.4 });
		const second: number[] = [];
		const joined = f.installer.install({ onProgress: (p) => second.push(p.received) });
		void f.installer.install();
		expect([first, second, steps(f.events)]).toEqual([[0, 400], [400], ["downloading 0/1000", "downloading 400/1000"]]);
		d.onProgress!({ received: 500, total: ARCHIVE, fraction: 0.5 });
		expect([first, second]).toEqual([[0, 400, 500], [400, 500]]);
		d.finish();
		await Promise.all([done, joined]);
	});

	test("canceled from the first progress of the call that joins", async () => {
		const f = fake();
		const first = f.installer.install().catch((e) => e);
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		const cancel = new AbortController();
		const second = f.installer.install({ signal: cancel.signal, onProgress: () => cancel.abort() }).catch((e) => e);
		await Bun.sleep(0);
		d.finish(); // too late, if it was heard
		expect([(await first)?.code, (await second)?.code]).toEqual(["aborted", "aborted"]);
		expect(f.count.apply).toBe(0);
	});

	test("canceled through either call's signal: it stops, both reject with `aborted`, and the next one starts afresh", async () => {
		const f = fake();
		const cancel = new AbortController();
		const first = f.installer.install().catch((e) => e);
		await f.downloading();
		const second = f.installer.install({ signal: cancel.signal }).catch((e) => e);
		cancel.abort();
		expect((await first).code).toBe("aborted");
		expect((await second).code).toBe("aborted");
		expect(f.count.apply).toBe(0);
		expect(f.events.at(-1)).toEqual({ progress: null, error: { code: "aborted", message: "the install was canceled" } });
		expect((await f.installer.status()).progress).toBeNull();

		const again = f.installer.install();
		(await f.downloading()).finish();
		await again;
		expect(f.count).toMatchObject({ download: 2, apply: 1 });
	});

	test("a signal that's already aborted starts nothing, and one that aborts later touches no other install", async () => {
		const f = fake();
		expect((await f.installer.install({ signal: AbortSignal.abort() }).catch((e) => e)).code).toBe("aborted");
		expect(f.count.check).toBe(0);
		const late = new AbortController();
		const first = f.installer.install({ signal: late.signal }).catch((e) => e);
		(await f.downloading()).fail(new UpdateError("download_failed", "HTTP 503"));
		expect((await first).code).toBe("download_failed");
		expect(f.events.at(-1)).toEqual({ progress: null, error: { code: "download_failed", message: "HTTP 503" } });
		const second = f.installer.install();
		const d = await f.downloading();
		late.abort();
		d.finish();
		await second;
	});

	test("nothing to install: invalid_args, as before", async () => {
		const f = fake();
		f.offer(null);
		expect((await f.installer.install().catch((e) => e)).code).toBe("invalid_args");
	});

	test("a listener that throws doesn't stop the install", async () => {
		const f = fake();
		const error = console.error;
		console.error = () => {};
		try {
			const done = f.installer.install({ onProgress: () => { throw new Error("app"); } });
			const d = await f.downloading();
			d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
			d.finish();
			await done;
		} finally {
			console.error = error;
		}
		expect(f.count.apply).toBe(1);
	});

	test("a fast download isn't told chunk by chunk, but its start, its end and the phases always are", async () => {
		const f = fake({ everyMs: 60_000 });
		const done = f.installer.install();
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		for (let received = 1; received <= ARCHIVE; received++) d.onProgress!({ received, total: ARCHIVE, fraction: received / ARCHIVE });
		d.onStep!({ phase: "verifying", patch: false, total: ARCHIVE });
		d.finish();
		await done;
		expect(steps(f.events)).toEqual(["downloading 0/1000", "downloading 1000/1000", "verifying 1000/1000", "installing 1000/1000"]);
	});

	test("a quit guard says no: asking again only quits again, and when the helper gives up the failure is told", async () => {
		const f = fake({ helperGoneMs: 40 });
		const done = f.installer.install();
		(await f.downloading()).finish();
		await done;
		await f.installer.install();
		expect(f.count).toMatchObject({ download: 1, apply: 1, quit: 1 });
		expect((await f.installer.status()).progress?.phase).toBe("installing");
		const failure: UpdateFailure = { version: "2.0.0", code: "quit_timeout", message: "timed out", date: "2026-12-23T00:00:00.000Z" };
		f.fails(failure);
		await Bun.sleep(80);
		expect(f.events.at(-1)).toEqual({ progress: null, failure });
		expect(await f.installer.status()).toEqual({ progress: null, failure });
		await f.installer.dismissFailure();
		expect(f.events.at(-1)).toEqual({ failure: null });
		expect((await f.installer.status()).failure).toBeNull();
	});

	test("the helper has just given up: asking again starts another install, instead of quitting for nothing", async () => {
		const f = fake({ helperGoneMs: 40 });
		const at = (ms: number): UpdateFailure => ({ version: "2.0.0", code: "quit_timeout", message: "timed out", date: new Date(Date.now() + ms).toISOString() });
		f.fails(at(-60_000)); // an earlier install's: this helper still waits
		const done = f.installer.install();
		(await f.downloading()).finish();
		await done;
		await f.installer.install();
		expect(f.count).toMatchObject({ download: 1, quit: 1 });
		f.unreadable(); // that isn't its word: a second helper could be after the same files
		await f.installer.install();
		expect(f.count).toMatchObject({ download: 1, quit: 2 });
		f.fails(at(0));
		const again = f.installer.install();
		await Bun.sleep(60); // the first one's own end doesn't end this one
		expect(f.count).toMatchObject({ download: 2, quit: 2 });
		expect(f.events.at(-1)).toMatchObject({ progress: null, failure: { code: "quit_timeout" } });
		f.now().onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		expect((await f.installer.status()).progress?.phase).toBe("downloading");
		f.now().finish();
		await again;
		expect(f.count).toMatchObject({ apply: 2, quit: 2 });
	});

	for (const said of ["shown", "dismissed"]) {
		test(`…its failure ${said}, and canceling while that's looked up starts nothing`, async () => {
			const f = fake();
			const done = f.installer.install();
			(await f.downloading()).finish();
			await done;
			f.fails({ version: "2.0.0", code: "quit_timeout", message: "timed out", date: "2026-12-23T00:00:00.000Z" });
			if (said === "dismissed") await f.installer.dismissFailure();
			const stop = new AbortController();
			const canceled = f.installer.install({ signal: stop.signal });
			stop.abort();
			await expect(canceled).rejects.toMatchObject({ code: "aborted" });
			expect(f.count).toMatchObject({ download: 1, quit: 0 });
			const again = f.installer.install();
			(await f.downloading()).finish();
			await again;
			expect(f.count).toMatchObject({ download: 2, apply: 2, quit: 0 });
		});
	}

	test("a version that runs well for want of a previous one: the windows that show the failure are told", async () => {
		const f = fake();
		await f.installer.confirm();
		expect(f.events).toEqual([]);
		f.fails({ version: "2.0.0", code: "swap_failed", message: "", date: "2026-12-23T00:00:00.000Z" });
		await f.installer.confirm();
		expect(f.events).toEqual([]);
		f.fails({ version: "1.0.0", code: "rollback_failed", message: "", date: "2026-12-23T00:00:00.000Z" });
		await f.installer.confirm();
		expect(f.events).toEqual([{ failure: null }]);
	});
});

describe.if(process.platform !== "win32")("with a real updater", () => {
	/** MyApp 1.0.0 installed, 2.0.0 published with a patch from it. */
	async function published({ patch = (bytes: Uint8Array) => bytes, archive = (path: string) => new Response(Bun.file(path)) as Response } = {}) {
		const { dir, cleanup } = await tempDir("updater-install-");
		cleanups.push(cleanup);
		const [installs, build, pub] = ["Applications", "build", "pub"].map((n) => join(dir, n)) as [string, string, string];
		await mkdir(pub, { recursive: true });
		const installed = await writeFakeApp(installs, "MyApp", "1.0.0", "/dev/null");
		const next = await writeFakeApp(build, "MyApp", "2.0.0", "/dev/null");
		// Big enough to come in several chunks.
		await Bun.write(join(next, "Contents", "Resources", "data"), crypto.getRandomValues(new Uint8Array(65536)));
		const artifact = await buildArtifact([next], join(pub, "app.tar.zst"));
		const patchPath = join(pub, "app.sdpatch");
		await Bun.write(patchPath, patch(createTreePatch(installed, next, { from: "1.0.0", to: "2.0.0", root: "MyApp.app" })));
		const patchSize = Bun.file(patchPath).size;
		const keys = await makeKeys();
		const manifest = await signedManifest(keys.privateKey, {
			artifacts: { "darwin-arm64": { url: "app.tar.zst", sha256: artifact.sha256, size: artifact.size, format: "tar.zst" } },
			patches: { "darwin-arm64": [{ from: "1.0.0", url: "app.sdpatch", sha256: await sha256File(patchPath), size: patchSize }] },
		} as never);
		const host = serveStatic({ "/update.json": () => Response.json(manifest), "/app.sdpatch": () => new Response(Bun.file(patchPath)), "/app.tar.zst": () => archive(artifact.path) });
		cleanups.push(host.stop);
		const updater = createUpdater({ manifestUrl: `${host.base}/update.json`, publicKey: keys.publicKey, currentVersion: "1.0.0", appName: "TestApp", dataDir: join(dir, "data"), platform: "darwin", arch: "arm64", installPath: join(installed, "Contents", "MacOS", "MyApp") });
		const events: UpdateEvent[] = [];
		const applied: Staged[] = [];
		const installer = createInstaller({ updater: { ...updater, apply: async (staged) => (applied.push(staged), {}) as never }, publish: (e) => void events.push(e), quit: () => {}, everyMs: 0, helperGoneMs: 60_000 });
		return { installer, updater, events, applied, host, dir, size: artifact.size, patchSize };
	}
	const phases = (events: UpdateEvent[]) => events.map((e) => (e.progress ? `${e.progress.phase} ${e.progress.patch ? "patch" : "archive"}` : `error ${e.error?.code}`)).filter((p, i, all) => p !== all[i - 1]);

	test("a delta patch: the total is the patch's", async () => {
		const f = await published();
		await f.installer.install();
		expect(phases(f.events)).toEqual(["downloading patch", "verifying patch", "installing patch"]);
		expect(new Set(f.events.map((e) => e.progress!.total))).toEqual(new Set([f.patchSize]));
		expect(f.applied[0]!.delta).toBeDefined();
	});

	test("a patch that can't be used: it starts again from 0, with the archive's total", async () => {
		const f = await published({ patch: () => new Uint8Array(500).fill(7) });
		await f.installer.install();
		expect(phases(f.events)).toEqual(["downloading patch", "verifying patch", "downloading archive", "verifying archive", "installing archive"]);
		const archive = f.events.filter((e) => !e.progress!.patch).map((e) => e.progress!);
		expect(archive[0]).toEqual({ version: "2.0.0", phase: "downloading", received: 0, total: f.size, fraction: 0, patch: false });
		expect(archive.at(-1)).toMatchObject({ received: f.size, total: f.size, fraction: 1 });
		expect(f.applied[0]!.delta).toBeUndefined();
	});

	test("canceled while the archive comes in: nothing is applied, and no part of it is left", async () => {
		let sent = 0;
		const f = await published({
			patch: () => new Uint8Array(500).fill(7),
			archive: () => new Response(new ReadableStream({ async pull(c) { await Bun.sleep(5); sent++; c.enqueue(new Uint8Array(100)); } })),
		});
		const cancel = new AbortController();
		const done = f.installer.install({ signal: cancel.signal, onProgress: (p) => !p.patch && p.received > 300 && cancel.abort() }).catch((e) => e);
		expect((await done).code).toBe("aborted");
		expect(f.applied).toEqual([]);
		expect(await Bun.file(join(f.dir, "data", "staging", "2.0.0", "update.tar.zst.part")).exists()).toBe(false);
		const then = sent;
		await Bun.sleep(50);
		expect(sent).toBeLessThanOrEqual(then + 1); // the connection is closed, not left to run
	});

	test("canceled while the patch is verified: it stops there, without falling back on an archive it already has", async () => {
		const f = await published({ patch: () => new Uint8Array(500).fill(7) });
		await f.updater.download((await f.updater.check())!); // leaves the verified archive
		const cancel = new AbortController();
		const done = f.installer.install({ signal: cancel.signal, onProgress: (p) => p.patch && p.phase === "verifying" && cancel.abort() }).catch((e) => e);
		expect((await done).code).toBe("aborted");
		expect(phases(f.events)).toEqual(["downloading patch", "verifying patch", "error aborted"]);
		expect(f.applied).toEqual([]);
	});

	test("canceled at the last step before the app is replaced", async () => {
		const f = await published({ archive: (path) => chunkedResponse(require("node:fs").readFileSync(path), 4) });
		const cancel = new AbortController();
		const done = f.installer.install({ signal: cancel.signal, onProgress: (p) => p.phase === "verifying" && cancel.abort() }).catch((e) => e);
		expect((await done).code).toBe("aborted");
		expect(f.applied).toEqual([]);
	});
});
