// The app's one install (install.ts): what it tells, who may stop it, and what a second call does.
// The first part drives a fake updater, step by step; the second a real one, against a local feed.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createTreePatch } from "./delta.ts";
import { sha256File } from "./download.ts";
import { UpdateError } from "./errors.ts";
import type { UpdateEvent, UpdateFailure, UpdateProgress } from "./events.ts";
import { createUpdater, type ApplyOptions, type DownloadOptions, type Staged, type UpdateInfo, type UpdaterOptions } from "./index.ts";
import { createInstaller } from "./install.ts";
import { buildArtifact, chunkedResponse, makeKeys, serveStatic, signedManifest, tempDir, writeFakeApp } from "./test-utils.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const ARCHIVE = 1000;
const steps = (events: UpdateEvent[]) => events.map((e) => (e.progress ? `${e.progress.phase} ${e.progress.received}/${e.progress.total}${e.progress.patch ? " patch" : ""}` : e.error ? `error ${e.error.code}` : JSON.stringify(e)));

/** An updater whose download goes on when the test says so. */
function fake({ everyMs = 0, helperGoneMs = 60_000, installOnQuit = false, applies = true } = {}) {
	const events: UpdateEvent[] = [];
	const count = { check: 0, download: 0, apply: 0, quit: 0, restart: 0 };
	const applied: ApplyOptions[] = [];
	const quits: string[] = [];
	let kept: string | null = null; // by an earlier run
	let gone: "layout_invalid" | "not_writable" | null = null; // what's ready can't be installed any more
	let interrupted: string | null = null;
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
			apply: async (_staged, options = {}) => {
				if (!applies) throw new UpdateError("helper_failed", "cannot start update helper");
				applied.push(options);
				return (count.apply++, (phase = "applying"), {}) as never;
			},
			status: async () => (phase && { phase }) as never,
			recall: async () => (kept ? ({ info: info(kept) } as Staged) : null),
			assertReady: async () => {
				if (gone) throw new UpdateError(gone, "not now");
			},
			restart: async () => void count.restart++,
			confirm: async () => void (failure = failure?.version === "1.0.0" ? null : failure),
			failure: async () => failure,
			dismissFailure: async () => void (failure = null),
		},
		publish: (event) => void events.push(event),
		quit: (reason) => (quits.push(reason), void count.quit++),
		interrupts: async () => interrupted,
		leave: async () => ({ hidden: true }),
		installOnQuit,
		everyMs,
		helperGoneMs,
	});
	const downloading = async () => {
		const before = count.download;
		for (let i = 0; i < 100 && count.download === before; i++) await Promise.resolve();
		expect(count.download).toBe(before + 1);
		return current;
	};
	/** 2.0.0 downloaded, the app still there. */
	const ready = async () => {
		const done = installer.download();
		(await downloading()).finish();
		await done;
	};
	return { installer, events, count, applied, quits, ready, keeps: (v: string) => (kept = v), loses: (code: typeof gone) => (gone = code), interrupts: (what: string | null) => (interrupted = what), downloading, offer: (v: string | null) => (offered = v), fails: (f: UpdateFailure) => ((failure = f), (phase = "failed")), now: () => current, unreadable: () => (phase = null) };
}

describe("one install for the whole app", () => {
	test("downloading, verifying, installing: to the caller and to everyone, and status() says where it is", async () => {
		const f = fake();
		const seen: UpdateProgress[] = [];
		const done = f.installer.downloadAndInstall({ onProgress: (p) => seen.push(p) });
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
		const first = f.installer.downloadAndInstall();
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		d.onProgress!({ received: 400, total: ARCHIVE, fraction: 0.4 });
		await f.installer.check();
		const seen: number[] = [];
		const second = f.installer.downloadAndInstall({ onProgress: (p) => seen.push(p.received) });
		expect(seen).toEqual([400]);
		d.finish();
		await Promise.all([first, second]);
		expect(f.count).toMatchObject({ download: 1, apply: 1 });
	});

	test("where it is is told to the one who joins, and to no one else", async () => {
		const f = fake();
		const first: number[] = [];
		const done = f.installer.downloadAndInstall({ onProgress: (p) => first.push(p.received) });
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		d.onProgress!({ received: 400, total: ARCHIVE, fraction: 0.4 });
		const second: number[] = [];
		const joined = f.installer.downloadAndInstall({ onProgress: (p) => second.push(p.received) });
		void f.installer.downloadAndInstall();
		expect([first, second, steps(f.events)]).toEqual([[0, 400], [400], ["downloading 0/1000", "downloading 400/1000"]]);
		d.onProgress!({ received: 500, total: ARCHIVE, fraction: 0.5 });
		expect([first, second]).toEqual([[0, 400, 500], [400, 500]]);
		d.finish();
		await Promise.all([done, joined]);
	});

	test("canceled from the first progress of the call that joins", async () => {
		const f = fake();
		const first = f.installer.downloadAndInstall().catch((e) => e);
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		const cancel = new AbortController();
		const second = f.installer.downloadAndInstall({ signal: cancel.signal, onProgress: () => cancel.abort() }).catch((e) => e);
		await Bun.sleep(0);
		d.finish(); // too late, if it was heard
		expect([(await first)?.code, (await second)?.code]).toEqual(["aborted", "aborted"]);
		expect(f.count.apply).toBe(0);
	});

	test("canceled through either call's signal: it stops, both reject with `aborted`, and the next one starts afresh", async () => {
		const f = fake();
		const cancel = new AbortController();
		const first = f.installer.downloadAndInstall().catch((e) => e);
		await f.downloading();
		const second = f.installer.downloadAndInstall({ signal: cancel.signal }).catch((e) => e);
		cancel.abort();
		expect((await first).code).toBe("aborted");
		expect((await second).code).toBe("aborted");
		expect(f.count.apply).toBe(0);
		expect(f.events.at(-1)).toEqual({ progress: null, error: { code: "aborted", message: "the install was canceled" } });
		expect((await f.installer.status()).progress).toBeNull();

		const again = f.installer.downloadAndInstall();
		(await f.downloading()).finish();
		await again;
		expect(f.count).toMatchObject({ download: 2, apply: 1 });
	});

	test("a signal that's already aborted starts nothing, and one that aborts later touches no other install", async () => {
		const f = fake();
		expect((await f.installer.downloadAndInstall({ signal: AbortSignal.abort() }).catch((e) => e)).code).toBe("aborted");
		expect(f.count.check).toBe(0);
		const late = new AbortController();
		const first = f.installer.downloadAndInstall({ signal: late.signal }).catch((e) => e);
		(await f.downloading()).fail(new UpdateError("download_failed", "HTTP 503"));
		expect((await first).code).toBe("download_failed");
		expect(f.events.at(-1)).toEqual({ progress: null, error: { code: "download_failed", message: "HTTP 503" } });
		const second = f.installer.downloadAndInstall();
		const d = await f.downloading();
		late.abort();
		d.finish();
		await second;
	});

	test("nothing to install: invalid_args, as before", async () => {
		const f = fake();
		f.offer(null);
		expect((await f.installer.downloadAndInstall().catch((e) => e)).code).toBe("invalid_args");
	});

	test("a listener that throws doesn't stop the install", async () => {
		const f = fake();
		const error = console.error;
		console.error = () => {};
		try {
			const done = f.installer.downloadAndInstall({ onProgress: () => { throw new Error("app"); } });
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
		const done = f.installer.downloadAndInstall();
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
		const done = f.installer.downloadAndInstall();
		(await f.downloading()).finish();
		await done;
		await f.installer.downloadAndInstall();
		expect(f.count).toMatchObject({ download: 1, apply: 1, quit: 1 });
		expect((await f.installer.status()).progress?.phase).toBe("installing");
		const failure: UpdateFailure = { version: "2.0.0", code: "quit_timeout", message: "timed out", date: "2026-12-23T00:00:00.000Z" };
		f.fails(failure);
		await Bun.sleep(80);
		expect(f.events.at(-1)).toEqual({ progress: null, failure });
		expect(await f.installer.status()).toEqual({ progress: null, staged: "2.0.0", failure });
		await f.installer.dismissFailure();
		expect(f.events.at(-1)).toEqual({ failure: null });
		expect((await f.installer.status()).failure).toBeNull();
	});

	test("the helper has just given up: asking again starts another one, instead of quitting for nothing, and downloads nothing", async () => {
		const f = fake({ helperGoneMs: 40 });
		const at = (ms: number): UpdateFailure => ({ version: "2.0.0", code: "quit_timeout", message: "timed out", date: new Date(Date.now() + ms).toISOString() });
		f.fails(at(-60_000)); // an earlier install's: this helper still waits
		const done = f.installer.downloadAndInstall();
		(await f.downloading()).finish();
		await done;
		await f.installer.downloadAndInstall();
		expect(f.count).toMatchObject({ download: 1, quit: 1 });
		f.unreadable(); // that isn't its word: a second helper could be after the same files
		await f.installer.downloadAndInstall();
		expect(f.count).toMatchObject({ download: 1, quit: 2 });
		f.fails(at(0));
		f.offer("2.1.0");
		await f.installer.check();
		const again = f.installer.downloadAndInstall();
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
			const done = f.installer.downloadAndInstall();
			(await f.downloading()).finish();
			await done;
			f.fails({ version: "2.0.0", code: "quit_timeout", message: "timed out", date: "2026-12-23T00:00:00.000Z" });
			if (said === "dismissed") await f.installer.dismissFailure();
			const stop = new AbortController();
			const canceled = f.installer.downloadAndInstall({ signal: stop.signal });
			stop.abort();
			await expect(canceled).rejects.toMatchObject({ code: "aborted" });
			expect(f.count).toMatchObject({ download: 1, quit: 0 });
			await f.installer.downloadAndInstall();
			expect(f.count).toMatchObject({ download: 1, apply: 2, quit: 0 }); // it's there: nothing to download again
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

describe("downloaded first, installed later", () => {
	const code = (what: Promise<unknown>) => what.then(() => "done", (e) => e.code);
	const failure: UpdateFailure = { version: "2.0.0", code: "quit_timeout", message: "", date: "2026-12-23T00:00:00.000Z" };

	test("download(): the app goes on, `staged` says that version, and nothing is downloaded twice", async () => {
		const f = fake();
		const seen: string[] = [];
		const done = f.installer.download({ onProgress: (p) => seen.push(p.phase) });
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		expect(await f.installer.status()).toMatchObject({ progress: { phase: "downloading" }, staged: null });
		d.onStep!({ phase: "verifying", patch: false, total: ARCHIVE });
		d.finish();
		await done;
		expect(seen).toEqual(["downloading", "verifying"]);
		expect(f.events.at(-1)).toEqual({ progress: null, staged: "2.0.0" });
		expect(await f.installer.status()).toEqual({ progress: null, staged: "2.0.0", failure: null });
		expect(f.count).toMatchObject({ apply: 0, quit: 0 });
		await f.installer.download();
		await f.installer.downloadAndInstall();
		expect(f.count).toMatchObject({ download: 1, apply: 1 });
		expect(steps(f.events.slice(-1))).toEqual(["installing 1000/1000"]);
	});

	test("downloadAndInstall() during a download joins it, and installs", async () => {
		const f = fake();
		const quiet = f.installer.download();
		const d = await f.downloading();
		const now = f.installer.downloadAndInstall();
		d.finish();
		await Promise.all([quiet, now]);
		expect(f.count).toMatchObject({ download: 1, apply: 1 });
		expect(f.events).toEqual([{ progress: { version: "2.0.0", phase: "installing", received: ARCHIVE, total: ARCHIVE, fraction: 1, patch: false }, staged: "2.0.0" }]);
	});

	test("nobody waits for a download() alone: its progress is `quiet`, until someone asks for the install", async () => {
		const f = fake();
		const alone = f.installer.download();
		const d = await f.downloading();
		d.onStep!({ phase: "downloading", patch: false, total: ARCHIVE });
		expect((await f.installer.status()).progress).toMatchObject({ phase: "downloading", quiet: true });
		const heard: UpdateProgress[] = [];
		const now = f.installer.downloadAndInstall({ onProgress: (p) => void heard.push(p) });
		await Bun.sleep(1);
		// Said at once, to every window and once to who asked: the next event can be a while.
		expect(f.events).toHaveLength(2);
		expect(f.events[0]!.progress).toMatchObject({ received: 0, quiet: true });
		expect(f.events[1]!.progress).toEqual({ version: "2.0.0", phase: "downloading", received: 0, total: ARCHIVE, fraction: 0, patch: false });
		expect(heard).toHaveLength(1);
		d.finish();
		await Promise.all([alone, now]);
		expect(f.events.at(-1)!.progress).not.toHaveProperty("quiet");
	});

	test("a newer one replaces it once it's ready, not before, nor if it fails. Its failure is said to who asked, and is `quiet`", async () => {
		const f = fake();
		await f.ready();
		f.offer("2.1.0");
		await f.installer.check();
		const failing = code(f.installer.download());
		(await f.downloading()).fail(new UpdateError("download_failed", "HTTP 503"));
		expect(await failing).toBe("download_failed");
		expect(f.events.at(-1)).toEqual({ progress: null, error: { code: "download_failed", message: "HTTP 503" }, quiet: true });
		expect((await f.installer.status()).staged).toBe("2.0.0");
		const second = f.installer.download();
		(await f.downloading()).finish();
		await second;
		expect((await f.installer.status()).staged).toBe("2.1.0");
	});

	test("download() of a version found while an older one comes in: both, one after the other", async () => {
		const f = fake();
		const old = f.installer.download();
		const d = await f.downloading();
		f.offer("2.1.0");
		await f.installer.check();
		const newer = f.installer.download();
		await Bun.sleep(0);
		d.finish();
		await old;
		(await f.downloading()).finish();
		await newer;
		expect((await f.installer.status()).staged).toBe("2.1.0");
	});

	test("its files are gone: it's downloaded again", async () => {
		const f = fake();
		await f.ready();
		f.loses("layout_invalid");
		const done = f.installer.download();
		(await f.downloading()).finish();
		await done;
		expect(f.count.download).toBe(2);
	});

	test("install(): nothing starts before every guard has said yes; then the helper does, and the app comes back", async () => {
		for (const relaunch of [undefined, "background"] as const) {
			const f = fake();
			await f.ready();
			const done = f.installer.install({ relaunch });
			await Bun.sleep(0);
			expect([f.quits, f.count.apply]).toEqual([[relaunch ? "update" : "api"], 0]);
			expect((await f.installer.status()).progress).toBeNull();
			await f.installer.quitting(relaunch ? "update" : "api");
			await done;
			expect(f.applied).toEqual([{ relaunch: relaunch ? { hidden: true } : true, quit: false }]);
			expect(steps(f.events.slice(-1))).toEqual(["installing 1000/1000"]);
		}
	});

	test("nothing ready: `not_staged`. The app can't be replaced where it is: said before it quits", async () => {
		const f = fake();
		expect(await code(f.installer.install())).toBe("not_staged");
		await f.ready();
		f.loses("not_writable");
		expect(await code(f.installer.install())).toBe("not_writable");
		expect(f.count.quit).toBe(0);
		f.loses(null);
		void f.installer.install();
		await Bun.sleep(0);
		expect(f.count.quit).toBe(1);
	});

	test("a guard says no: `busy` at once, nothing told to anyone, and it stays ready", async () => {
		const f = fake();
		await f.ready();
		const told = f.events.length;
		const [first, second] = [code(f.installer.install({ relaunch: "background" })), code(f.installer.install({ relaunch: "background" }))];
		await Bun.sleep(0);
		f.installer.stays();
		expect([await first, await second]).toEqual(["busy", "busy"]);
		expect(f.count).toMatchObject({ quit: 1, apply: 0 });
		expect(f.events).toHaveLength(told);
		expect(await f.installer.status()).toEqual({ progress: null, staged: "2.0.0", failure: null });
		const again = f.installer.install({ relaunch: "background" });
		await Bun.sleep(0);
		await f.installer.quitting("update");
		await again;
		expect(f.count.apply).toBe(1);
	});

	test("in the background, `busy` without asking to quit when something would be lost; in front, that's the guards' business", async () => {
		const f = fake();
		await f.ready();
		f.interrupts("a page has changes that aren't saved");
		expect(await code(f.installer.install({ relaunch: "background" }))).toBe("busy");
		expect(f.count.quit).toBe(0);
		void f.installer.install();
		await Bun.sleep(0);
		expect(f.quits).toEqual(["api"]);
	});

	test("in the background, a newer version coming in isn't cut; in front, it's what is ready that's installed", async () => {
		const f = fake();
		await f.ready();
		f.offer("2.1.0");
		await f.installer.check();
		void f.installer.download().catch(() => {});
		await f.downloading();
		expect(await code(f.installer.install({ relaunch: "background" }))).toBe("busy");
		const done = f.installer.install();
		await Bun.sleep(0);
		await f.installer.quitting("api");
		await done;
		expect(f.events.at(-1)!.progress).toMatchObject({ version: "2.0.0", phase: "installing" });
	});

	test("the user quits meanwhile: the app doesn't come back from that", async () => {
		const f = fake({ installOnQuit: true });
		await f.ready();
		const done = code(f.installer.install({ relaunch: "background" }));
		await Bun.sleep(0);
		await f.installer.quitting("menu");
		expect(await done).toBe("done");
		expect(f.applied).toEqual([{ relaunch: false, quit: false }]);
		const without = fake();
		await without.ready();
		const refused = code(without.installer.install({ relaunch: "background" }));
		await Bun.sleep(0);
		await without.installer.quitting("menu");
		expect([await refused, without.count.apply]).toEqual(["busy", 0]);
	});

	test("the helper doesn't start: the app comes back all the same, on the version it had", async () => {
		const f = fake({ applies: false });
		await f.ready();
		const done = code(f.installer.install());
		await Bun.sleep(0);
		const error = console.error;
		console.error = () => {};
		await f.installer.quitting("api").finally(() => (console.error = error));
		expect([await done, f.count.restart]).toEqual(["helper_failed", 1]);
	});

	test("installOnQuit: the user's own quits, not the session's end, and never without it", async () => {
		const own = process.platform === "win32" ? ["api", "menu", "lastWindowClosed"] : ["api", "menu", "lastWindowClosed", "system"];
		for (const reason of ["api", "menu", "lastWindowClosed", "system", "logout", "shutdown", "signal"] as const) {
			const [f, without, nothing] = [fake({ installOnQuit: true }), fake(), fake({ installOnQuit: true })];
			await Promise.all([f.ready(), without.ready()]);
			await Promise.all([f, without, nothing].map(({ installer }) => installer.quitting(reason)));
			expect([reason, f.applied, without.count.apply, nothing.count.apply]).toEqual([reason, own.includes(reason) ? [{ relaunch: false, quit: false }] : [], 0, 0]);
		}
	});

	test("the user takes longer to answer than the helper waits: the app comes back all the same, unless a guard has said no", async () => {
		for (const installOnQuit of [false, true]) {
			const f = fake({ installOnQuit });
			const done = f.installer.downloadAndInstall();
			(await f.downloading()).finish();
			await done;
			f.fails({ version: "2.0.0", code: "quit_timeout", message: "", date: "" });
			await f.installer.quitting("api");
			expect(f.applied.map((o) => o.relaunch)).toEqual([true, true]);

			const g = fake({ installOnQuit });
			const other = g.installer.downloadAndInstall();
			(await g.downloading()).finish();
			await other;
			g.installer.stays();
			g.fails({ version: "2.0.0", code: "quit_timeout", message: "", date: "" });
			await g.installer.quitting("api").catch(() => {}); // the user's own, later
			expect(g.applied.map((o) => o.relaunch)).toEqual(installOnQuit ? [true, false] : [true]);
		}
	});

	test("a helper already waits for the app to quit: no second one", async () => {
		const f = fake({ installOnQuit: true });
		await f.ready();
		await f.installer.downloadAndInstall();
		await f.installer.quitting("api");
		expect(f.count.apply).toBe(1);
		await f.installer.install();
		expect([f.count.apply, f.quits]).toEqual([1, ["api"]]);
		f.fails(failure); // it gave up
		const done = f.installer.install();
		await Bun.sleep(0);
		await f.installer.quitting("api");
		await done;
		expect(f.count.apply).toBe(2);
	});

	test("what an earlier run left ready is said once it's checked, and a call made meanwhile waits for that", async () => {
		const f = fake();
		f.keeps("2.0.0");
		const recalled = f.installer.recall();
		expect((await f.installer.status()).staged).toBeNull();
		const done = f.installer.install();
		await recalled;
		expect(f.events).toEqual([{ staged: "2.0.0" }]);
		await Bun.sleep(0);
		await f.installer.quitting("api");
		await done;
		expect(f.count).toMatchObject({ check: 0, download: 0, apply: 1 });
	});
});

describe.if(process.platform !== "win32")("with a real updater", () => {
	/** MyApp 1.0.0 installed, 2.0.0 published with a patch from it. */
	async function published({ patch = (bytes) => bytes, archive = (path: string) => new Response(Bun.file(path)) as Response }: { patch?: (bytes: Uint8Array) => Uint8Array; archive?: (path: string) => Response } = {}) {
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
		const options = { manifestUrl: `${host.base}/update.json`, publicKey: keys.publicKey, currentVersion: "1.0.0", appName: "TestApp", dataDir: join(dir, "data"), platform: "darwin", arch: "arm64", installPath: join(installed, "Contents", "MacOS", "MyApp") } satisfies UpdaterOptions;
		const updater = createUpdater(options);
		const events: UpdateEvent[] = [];
		const applied: Staged[] = [];
		const installer = createInstaller({ updater: { ...updater, apply: async (staged) => (applied.push(staged), {}) as never }, publish: (e) => void events.push(e), quit: () => {}, everyMs: 0, helperGoneMs: 60_000 });
		return { options, installer, updater, events, applied, host, dir, size: artifact.size, patchSize };
	}
	const phases = (events: UpdateEvent[]) => events.map((e) => (e.progress ? `${e.progress.phase} ${e.progress.patch ? "patch" : "archive"}` : `error ${e.error?.code}`)).filter((p, i, all) => p !== all[i - 1]);

	test("a delta patch: the total is the patch's", async () => {
		const f = await published();
		await f.installer.downloadAndInstall();
		expect(phases(f.events)).toEqual(["downloading patch", "verifying patch", "installing patch"]);
		expect(new Set(f.events.map((e) => e.progress!.total))).toEqual(new Set([f.patchSize]));
		expect(f.applied[0]!.delta).toBeDefined();
	});

	test("a patch that can't be used: it starts again from 0, with the archive's total", async () => {
		const f = await published({ patch: () => new Uint8Array(500).fill(7) });
		await f.installer.downloadAndInstall();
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
		const done = f.installer.downloadAndInstall({ signal: cancel.signal, onProgress: (p) => !p.patch && p.received > 300 && cancel.abort() }).catch((e) => e);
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
		const done = f.installer.downloadAndInstall({ signal: cancel.signal, onProgress: (p) => p.patch && p.phase === "verifying" && cancel.abort() }).catch((e) => e);
		expect((await done).code).toBe("aborted");
		expect(phases(f.events)).toEqual(["downloading patch", "verifying patch", "error aborted"]);
		expect(f.applied).toEqual([]);
	});

	/** The app started again: another updater on the same folders. The feed is gone. */
	const relaunched = (f: Awaited<ReturnType<typeof published>>, version = "1.0.0") => {
		f.host.stop();
		return createUpdater({ ...f.options, currentVersion: version });
	};
	const files = (f: Awaited<ReturnType<typeof published>>) => readdirSync(join(f.dir, "data", "staging"));

	test("ready, and the app started again: it's checked without the network, from the patch or the archive", async () => {
		for (const patch of [undefined, () => new Uint8Array(500).fill(7)]) {
			const f = await published({ patch });
			await f.installer.check();
			await f.installer.download();
			const kept = relaunched(f);
			await kept.confirm();
			const staged = (await kept.recall())!;
			expect([staged.info.version, !!staged.delta]).toEqual(["2.0.0", !patch]);
			await kept.assertReady(staged);
			expect(await Bun.file(join(staged.payloadDir, "MyApp.app", "Contents", "Resources", "data")).exists()).toBe(true);
			expect(await relaunched(f).recall()).not.toBeNull(); // and at the launch after that
		}
	});

	test("…damaged, half there, or for a version that runs now: nothing is ready, and nothing is left", async () => {
		const breaks: Record<string, (f: Awaited<ReturnType<typeof published>>) => unknown> = {
			damaged: (f) => Bun.write(join(f.dir, "data", "staging", "2.0.0", "update.sdpatch"), "x".repeat(f.patchSize)),
			gone: (f) => rmSync(join(f.dir, "data", "staging", "2.0.0", "update.sdpatch")),
			"another feed's": async (f) => {
				const path = join(f.dir, "data", "staged.json");
				const kept = await Bun.file(path).json();
				await Bun.write(path, JSON.stringify({ ...kept, text: kept.text.replace("2.0.0", "2.0.1") }));
			},
			unreadable: (f) => Bun.write(join(f.dir, "data", "staged.json"), "{"),
		};
		for (const [how, damage] of Object.entries(breaks)) {
			const f = await published();
			await f.installer.check();
			await f.installer.download();
			await damage(f);
			expect([how, await relaunched(f).recall()]).toEqual([how, null]);
			expect([how, existsSync(join(f.dir, "data", "staged.json")) && how !== "unreadable"]).toEqual([how, false]);
			if (how !== "unreadable") expect([how, files(f)]).toEqual([how, []]);
		}
		const f = await published();
		await f.installer.check();
		await f.installer.download();
		expect(await relaunched(f, "2.0.0").recall()).toBeNull();
		expect(files(f)).toEqual([]);
	});

	test("the version that was ready stays until the newer one is, whatever happens to that one", async () => {
		const f = await published();
		const first = (await f.updater.check())!;
		await f.updater.download(first);
		const newer = { ...first, version: "2.1.0", patch: undefined, artifact: { ...first.artifact, sha256: "0".repeat(64) } };
		await expect(f.updater.download(newer)).rejects.toMatchObject({ code: "hash_mismatch" });
		expect(files(f)).toContain("2.0.0");
		expect((await relaunched(f).recall())?.info.version).toBe("2.0.0");
	});

	test("canceled at the last step before the app is replaced", async () => {
		const f = await published({ archive: (path) => chunkedResponse(require("node:fs").readFileSync(path), 4) });
		const cancel = new AbortController();
		const done = f.installer.downloadAndInstall({ signal: cancel.signal, onProgress: (p) => p.phase === "verifying" && cancel.abort() }).catch((e) => e);
		expect((await done).code).toBe("aborted");
		expect(f.applied).toEqual([]);
	});
});
