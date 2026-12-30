// The updater from a page: the page's own code (platform/index.ts, the store) against the server's
// routes, behind the gate, with the broadcast in between played by a fake native layer.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { startGate } from "../gate.ts";
import { updater } from "../platform/index.ts";
import { mockPlatform } from "../platform/bus.ts";
import { UpdateError } from "./errors.ts";
import { UPDATE_CHANNEL, type UpdateEvent, type UpdateFailure, type UpdateProgress } from "./events.ts";
import type { DownloadOptions, Staged, UpdateInfo } from "./index.ts";
import { createInstaller, type Installer } from "./install.ts";
import { updateRoutes } from "./routes.ts";

const realFetch = globalThis.fetch;
let stop: () => void = () => {};
let cookie = "";
let origin = "";
let native: ReturnType<typeof mockPlatform>;
const requests: string[] = [];

/** A page of the app: relative URLs, its cookie and its Origin. */
function openPage(installer: Installer | null, holdMs = 5000) {
	const gate = startGate({ handler: () => new Response("app"), secret: "s", extra: updateRoutes(installer, holdMs) });
	stop = () => void gate.server.stop(true);
	origin = gate.origin;
	return realFetch(`${origin}/__desktop/auth?t=s`, { redirect: "manual" }).then((auth) => {
		cookie = auth.headers.get("set-cookie")!.split(";")[0]!;
		(globalThis as any).location = new URL(origin);
		globalThis.fetch = ((path: string, init: RequestInit = {}) => {
			requests.push(path.split("/").at(-1)!);
			return realFetch(new URL(path, origin), { ...init, headers: { ...(init.headers as object), cookie, origin } });
		}) as typeof fetch;
	});
}

let download: (DownloadOptions & { finish: () => void; fail: (err: unknown) => void }) | undefined;
let failure: UpdateFailure | null;
let applied: number;
const makeInstaller = () =>
	createInstaller({
		updater: {
			check: async () => ({ version: "2.0.0", currentVersion: "1.0.0", mandatory: false, artifact: { url: "https://x/a", format: "tar.zst", size: 100 } }) as unknown as UpdateInfo,
			download: (info, options = {}) =>
				new Promise<Staged>((resolve, reject) => {
					options.signal?.addEventListener("abort", () => reject(new UpdateError("aborted", "download aborted")));
					download = { ...options, finish: () => resolve({ info } as Staged), fail: reject };
				}),
			recall: async () => null,
			assertReady: async () => {},
			restart: async () => {},
			confirm: async () => {},
			apply: async () => (applied++, {}) as never,
			status: async () => ({ phase: "applying" }) as never,
			failure: async () => failure,
			dismissFailure: async () => void (failure = null),
		},
		publish: (event: UpdateEvent) => native.emit("message", { channel: UPDATE_CHANNEL, data: JSON.parse(JSON.stringify(event)), from: 0 }),
		quit: () => {},
		everyMs: 0,
		helperGoneMs: 60_000,
	});

const until = async (what: () => unknown) => {
	for (let i = 0; i < 400 && !what(); i++) await Bun.sleep(5);
	expect(what()).toBeTruthy();
};

beforeEach(() => {
	native = mockPlatform();
	download = undefined;
	failure = null;
	applied = 0;
	requests.length = 0;
});
afterEach(() => {
	stop();
	globalThis.fetch = realFetch;
	delete (globalThis as any).location;
});

test("from a page: onProgress is called as in server code, and a download longer than a request can be is waited for", async () => {
	await openPage(makeInstaller(), 20);
	const update = (await updater.check())!;
	expect(update.version).toBe("2.0.0");
	const seen: UpdateProgress[] = [];
	const done = update.downloadAndInstall({ onProgress: (p) => seen.push(p) });
	await until(() => download);
	download!.onStep!({ phase: "downloading", patch: true, total: 100 });
	download!.onProgress!({ received: 40, total: 100, fraction: 0.4 });
	await Bun.sleep(100);
	download!.finish();
	await done;
	expect(requests.filter((r) => r === "install")).toHaveLength(1);
	expect(requests.filter((r) => r === "wait").length).toBeGreaterThan(1);
	expect(seen.slice(0, 2)).toEqual([
		{ version: "2.0.0", phase: "downloading", received: 0, total: 100, fraction: 0, patch: true },
		{ version: "2.0.0", phase: "downloading", received: 40, total: 100, fraction: 0.4, patch: true },
	]);
	expect(applied).toBe(1);
	// The call is over: another install's progress isn't its own.
	const then = seen.length;
	native.emit("message", { channel: UPDATE_CHANNEL, data: { progress: seen[0] }, from: 0 });
	expect(seen).toHaveLength(then);
});

test("a page that joins an install is told where it is at once, and the others hear nothing again", async () => {
	const installer = makeInstaller();
	await openPage(installer);
	const update = (await updater.check())!;
	const first: number[] = [];
	const done = installer.downloadAndInstall({ onProgress: (p) => first.push(p.received) });
	await until(() => download);
	download!.onStep!({ phase: "downloading", patch: false, total: 100 });
	download!.onProgress!({ received: 40, total: 100, fraction: 0.4 });
	const followed: number[] = [];
	const off = updater.onProgress((p) => followed.push(p!.received));
	const seen: number[] = [];
	const joined = Promise.all([
		update.downloadAndInstall({ onProgress: (p) => seen.push(p.received) }),
		update.downloadAndInstall({ onProgress: () => { throw new Error("app"); } }),
	]);
	await until(() => seen.length);
	expect([seen, first, followed]).toEqual([[40], [0, 40], []]);
	download!.onProgress!({ received: 60, total: 100, fraction: 0.6 });
	expect([seen, first, followed]).toEqual([[40, 60], [0, 40, 60], [60]]);
	download!.finish();
	await Promise.all([done, joined]);
	off();
});

test("a page's signal cancels the install on the server", async () => {
	await openPage(makeInstaller());
	const update = (await updater.check())!;
	const cancel = new AbortController();
	const done = update.downloadAndInstall({ signal: cancel.signal }).catch((e) => e);
	await until(() => download);
	cancel.abort();
	expect(await done).toMatchObject({ name: "NativeApiError", code: "aborted" });
	expect(download!.signal!.aborted).toBe(true);
	expect(applied).toBe(0);
	const asked = requests.length;
	expect(await update.downloadAndInstall({ signal: AbortSignal.abort() }).catch((e) => e)).toMatchObject({ code: "aborted" });
	expect(requests).toHaveLength(asked);
});

test("a cancel that gets there before its install still cancels it, and only that one", async () => {
	await openPage(makeInstaller());
	const post = (op: string, body?: object) => fetch(`/__desktop/update/${op}`, { method: "POST", body: body && JSON.stringify(body) });
	await post("cancel", { call: "a" });
	const canceled = await post("install", { call: "a" });
	expect([canceled.status, (await canceled.json()).code]).toEqual([500, "aborted"]);
	expect(download).toBeUndefined();
	const other = post("install", { call: "b" });
	await until(() => download);
	await post("cancel", { call: "c" });
	download!.finish();
	expect((await other).status).toBe(200);
	expect(applied).toBe(1);
	expect((await post("wait", { call: "nobody" })).status).toBe(500);
	expect((await post("install", { call: "../etc" })).status).toBe(200); // not an id: as without one, it waits for the end
});

test("a page that closes cancels nothing: the install goes on, and another page follows it to its end", async () => {
	await openPage(makeInstaller());
	const closing = new AbortController();
	const gone = realFetch(`${origin}/__desktop/update/install`, { method: "POST", headers: { cookie, origin }, body: JSON.stringify({ call: "gone" }), signal: closing.signal }).catch((e) => e.name);
	await until(() => download);
	download!.onStep!({ phase: "downloading", patch: false, total: 100 });
	closing.abort(); // the connection, as WebKit does when the page goes
	expect(await gone).toBe("AbortError");
	await Bun.sleep(50);
	expect(download!.signal!.aborted).toBe(false);

	const followed: [string | undefined, string | undefined][] = [];
	const off = updater.onProgress((p, error) => followed.push([p?.phase, error?.code]));
	expect((await updater.status()).progress).toMatchObject({ phase: "downloading", total: 100 });
	download!.fail(new UpdateError("hash_mismatch", "sha256 mismatch"));
	await until(() => followed.length);
	expect(followed).toEqual([[undefined, "hash_mismatch"]]);
	off();
	expect((await updater.status()).progress).toBeNull();
});

test("another origin gets nothing, whatever the operation", async () => {
	await openPage(makeInstaller());
	for (const op of ["check", "install", "wait", "cancel", "status", "dismiss"]) {
		for (const from of ["https://example.com", "null", undefined]) {
			const res = await realFetch(`${origin}/__desktop/update/${op}`, { method: "POST", headers: { cookie, ...(from && { origin: from }) } });
			expect([op, res.status]).toEqual([op, 403]);
		}
		expect((await realFetch(`${origin}/__desktop/update/${op}`, { method: "POST", headers: { origin } })).status).toBe(403); // no session
	}
	expect(download).toBeUndefined();
});

test("no update feed, or no updater at all (`vite dev`): unavailable, and a status with nothing in it", async () => {
	await openPage(null);
	expect(await updater.check().catch((e) => e)).toMatchObject({ code: "unavailable" });
	expect(await updater.status()).toEqual({ progress: null, staged: null, failure: null });
	globalThis.fetch = (async () => new Response("<h1>Not found</h1>", { status: 404 })) as unknown as typeof fetch;
	expect(await updater.check().catch((e) => e)).toMatchObject({ code: "unavailable" });
	expect(await updater.status()).toEqual({ progress: null, staged: null, failure: null });
});

test("an answer that isn't the updater's is an error, not \"no update\" nor \"installed\"", async () => {
	await openPage(makeInstaller());
	const update = (await updater.check())!;
	for (const body of ["<!doctype html><h1>Sign in</h1>", "", '{"version":"2.0', "OK", '{"message":"Sign in"}', "[]", '"OK"', "1"]) {
		globalThis.fetch = (async () => new Response(body, { status: 200 })) as unknown as typeof fetch;
		const error = { name: "NativeApiError", code: "internal", message: expect.stringMatching(/^update \w+: the answer \(.+\) isn't the updater's/) };
		expect(await updater.check().then(() => "no update", (e) => e)).toMatchObject(error);
		expect(await update.downloadAndInstall().then(() => "installed", (e) => e)).toMatchObject(error);
		expect(await updater.status().catch((e) => e)).toMatchObject(error);
		expect(await updater.dismissFailure().then(() => "dismissed", (e) => e)).toMatchObject(error);
	}
	globalThis.fetch = (async () => new Response("<h1>Bad gateway</h1>", { status: 502 })) as unknown as typeof fetch;
	expect(await updater.check().catch((e) => e)).toMatchObject({ code: "internal" });
});

// One test: the store starts following at the first read, once per page.
test("host.update: progress, installError and failure follow the app, from the first read", async () => {
	const { update } = await import("../platform/stores.svelte.ts");
	const { buildHost } = await import("../host/build.ts");
	const host = buildHost();
	failure = { version: "2.0.0", code: "rolled_back", message: "restored 1.0.0", date: "2026-12-23T00:00:00.000Z" };
	await openPage(makeInstaller());
	await Bun.sleep(20);
	expect(requests).toEqual([]); // nothing read yet
	expect(host.update.failure).toBeNull();
	await until(() => host.update.failure);
	expect(host.update.failure).toEqual(failure);
	expect(requests).toEqual(["status"]);

	await host.update.dismissFailure();
	expect(host.update.failure).toBeNull();
	expect(failure).toBeNull();

	const install = () => realFetch(`${origin}/__desktop/update/install`, { method: "POST", headers: { cookie, origin } }); // another window
	const first = install();
	await until(() => download);
	download!.onStep!({ phase: "downloading", patch: false, total: 100 });
	expect(host.update.progress).toMatchObject({ phase: "downloading", fraction: 0 });
	download!.fail(new UpdateError("download_failed", "HTTP 503"));
	await first;
	expect(host.update.progress).toBeNull();
	expect(host.update.installError).toMatchObject({ code: "download_failed", message: "HTTP 503" });

	download = undefined;
	const cancel = new AbortController();
	const second = (await updater.check())!.downloadAndInstall({ signal: cancel.signal }).catch((e) => e);
	await until(() => download);
	download!.onStep!({ phase: "downloading", patch: false, total: 100 });
	expect(host.update.installError).toBeNull();
	cancel.abort();
	await second;
	expect(host.update.progress).toBeNull();
	expect(host.update.installError).toBeNull(); // canceled isn't an error to show
	expect(typeof host.update.onProgress).toBe("function");
	expect(update.installError).toBeNull();
});
