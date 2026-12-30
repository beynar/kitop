/**
 * Auto-updater: signed static manifest -> verified download -> post-exit swap
 * helper -> confirm / automatic rollback. See ./README.md.
 */
import { closeSync, lstatSync, openSync, writeSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import os from "node:os";
import { basename, join } from "node:path";
import { extractArchive } from "./archive.ts";
import { downloadVerified, hasVerifiedFile, requireSecure, type DownloadProgress } from "./download.ts";
import { UpdateError } from "./errors.ts";
import type { UpdateFailure } from "./events.ts";
import { HELPER_WAIT_SEC, helperCommand, OPENED, psQuote, renderPs1Helper, renderShHelper, runs, shLaunch, windowsLauncher, type HelperPlan, type PlannedMove } from "./helper.ts";
import { isSemver, parseSignedManifest, type Artifact, type PlatformKey, type UpdateManifest } from "./manifest.ts";
import { APP_FOLDER_MARKER, defaultDataDir, isCompiledBinary, locateInstall, platformKeyOf, type InstallLocation } from "./platform.ts";
import { codeFiles, verifyMacUpdate, verifyWindowsUpdate } from "./signature.ts";
import { SCENE_FILE, clearFailure, clearState, readFailure, readState, writeFailure, writeJson, writeState, type Move, type UpdateState } from "./state.ts";

export { UpdateError, type UpdateErrorCode } from "./errors.ts";
export type { DownloadProgress } from "./download.ts";
export type { UpdateFailure, UpdateFailureCode } from "./events.ts";
export type { Artifact, ArchiveFormat, PlatformKey, UpdateManifest } from "./manifest.ts";
export type { InstallLocation } from "./platform.ts";
export type { Move, Phase, UpdateState } from "./state.ts";

export interface UpdaterOptions {
	/** URL of update.json. `{channel}` is substituted with the channel. */
	manifestUrl: string;
	/** base64 raw Ed25519 public key(s). Several keys = rotation window. */
	publicKey: string | readonly string[];
	currentVersion: string;
	/** Must equal manifest.name; also names the default data directory. */
	appName: string;
	/** Default "stable". The manifest's channel must match exactly. */
	channel?: string;
	/** Where staged downloads, state.json and helper scripts live. Default: per-OS app data dir + "/updates". */
	dataDir?: string;
	fetch?: typeof fetch;

	// --- overrides (tests, unusual layouts) ---
	/** Default process.platform. */
	platform?: NodeJS.Platform;
	/** Default process.arch. */
	arch?: string;
	/** Executable or .app to update. Default: derived from process.execPath (compiled binaries only). */
	installPath?: string;
	/** How long check() waits for the manifest. Default 30 s. */
	checkTimeoutMs?: number;
	/** Unconfirmed starts of a new version before rollbackIfNeeded() restores the old one. Default 2. */
	maxAttempts?: number;
	/** How long the helper waits for the app to exit. Default 120 s. */
	waitTimeoutSec?: number;
	/** How apply()/restart() terminate the app. Default: process.exit(0) on the main thread, SIGTERM to the process from a Worker. */
	quit?: () => unknown;
	/** argv the helper uses to relaunch. Default: `open <App>.app` on macOS, the executable elsewhere. */
	relaunchCommand?: string[];
	/** Where $APPIMAGE and $APPDIR are read. Default process.env. */
	env?: Record<string, string | undefined>;
}

export interface UpdateInfo {
	version: string;
	currentVersion: string;
	channel: string;
	releasedAt: string;
	notes?: string;
	/** True when currentVersion < manifest.minimumVersion: the app should not let the user skip this update. */
	mandatory: boolean;
	platformKey: PlatformKey;
	/** The artifact for this platform, `url` resolved to absolute. */
	artifact: Artifact;
	/** A delta patch from the installed version, when the release ships one (url resolved). */
	patch?: { from: string; url: string; sha256: string; size: number };
	manifest: UpdateManifest;
	/** The signed text it comes from, and where it was. download() keeps it with the files, for recall(). */
	feed?: { url: string; text: string };
}

export interface Staged {
	info: UpdateInfo;
	stagingDir: string;
	archivePath: string;
	/** Extracted archive root. */
	payloadDir: string;
	/** Top-level names inside payloadDir. */
	entries: string[];
	/** Set when the bundle was rebuilt from a delta patch instead of the full archive. */
	delta?: { files: number; bytes: number };
}

/** What download() starts doing. A patch that can't be used is followed by the same two steps for the full archive. */
export interface DownloadStep {
	phase: "downloading" | "verifying";
	/** The delta patch, or the full archive. */
	patch: boolean;
	/** Its size in bytes, from the signed manifest. */
	total: number;
}

export interface DownloadOptions {
	onProgress?: (p: DownloadProgress) => void;
	onStep?: (step: DownloadStep) => void;
	/** Stops the download at once, and what comes after it at its next step. */
	signal?: AbortSignal;
}

/** A relaunch that doesn't bring the app to the front (macOS: elsewhere, its windows see to it). */
export interface Relaunch {
	/** The app was hidden. */
	hidden?: boolean;
	/** The app was in front, then (ms): it's in front again if nobody has touched the Mac since. */
	frontSince?: number;
}

export interface ApplyOptions {
	/** Relaunch the app after the swap (or after a failed swap, the restored version). */
	relaunch?: boolean | Relaunch;
	relaunchArgs?: string[];
	/** Quit the app after spawning the helper. Default true. Tests pass false. */
	quit?: boolean;
	/** PID the helper waits for. Default process.pid. */
	waitForPid?: number;
	/** Write the helper script and return its command without running it or quitting. */
	dryRun?: boolean;
}

export interface ApplyHandle {
	scriptPath: string;
	command: string[];
	moves: Move[];
	/** Set unless dryRun. */
	pid?: number;
	/** Not on Windows, where the helper isn't the app's child. */
	exited?: Promise<number>;
}

/** What a launch of the app was asked with, for the one that takes its place. */
export interface LaunchAsked {
	args?: string[];
	/** macOS: the links and documents it was opened with. Asked for once it's sure to leave. */
	links?(): string[];
	/** The system lets one app run at a time (`singleInstance`, not macOS): one that's still open is its business. */
	single?: boolean;
	/** Tests: the process that leaves, instead of this one, which stays. */
	waitForPid?: number;
	/** How long it waits for an app that's still open to quit, which can have been asked not to. 5 s by default. */
	atMostMs?: number;
}

export interface Updater {
	readonly dataDir: string;
	readonly channel: string;
	check(opts?: { signal?: AbortSignal }): Promise<UpdateInfo | null>;
	/** Its files stay for recall(), and those of the version that was ready until these are. */
	download(info: UpdateInfo, opts?: DownloadOptions): Promise<Staged>;
	/** What an earlier run of the app downloaded and didn't install, checked again without the network. Null: none, or it can't be used, and it's deleted. Call it after confirm(). */
	recall(): Promise<Staged | null>;
	/** Throws when it couldn't be installed now: its files are gone, or the app can't be replaced where it is. */
	assertReady(staged: Staged): Promise<void>;
	apply(staged: Staged, opts?: ApplyOptions): Promise<ApplyHandle>;
	/** Call after a healthy start of the new version: deletes the `.kitop-old` copies, staging and state. */
	confirm(): Promise<void>;
	/** Call first at startup: the app can be opened while a helper is at its files. Waits for it, and returns true when this process has to leave: the installed version is set to open in its place, or is open. */
	giveWay(launch?: LaunchAsked): Promise<boolean>;
	/** Call early at startup. Returns true if it restored the previous version (then call restart()). */
	rollbackIfNeeded(): Promise<boolean>;
	/** Current update state, if any. */
	status(): Promise<UpdateState | null>;
	/** The last update that failed or was rolled back. confirm() doesn't forget it: only dismissFailure() does, or running that version or a newer one. A failed rollback leaves that version running: it's told until a confirm(). */
	failure(): Promise<UpdateFailure | null>;
	/** The user knows: failure() is null until another update fails. check() still skips a rolled-back version. */
	dismissFailure(): Promise<void>;
	/** Wait for this process to exit, then relaunch the installed app. Quits unless { quit: false }. */
	restart(opts?: { quit?: boolean; args?: string[]; waitForPid?: number; relaunch?: Relaunch }): Promise<void>;
	/** Resolved install location (throws install_not_found when running uncompiled without installPath). */
	install(): InstallLocation;
}

const MAX_MANIFEST_BYTES = 1 << 20;
/** After the files are replaced, for how long a launch can have started from the old ones. */
const JUST_REPLACED_MS = 10_000;

async function exists(path: string): Promise<boolean> {
	try {
		await lstat(path);
		return true;
	} catch {
		return false;
	}
}

/** How many of them there are. */
const present = async (paths: string[]) => (await Promise.all(paths.map(exists))).filter(Boolean).length;

const alive = (pid: number) => {
	try {
		return process.kill(pid, 0);
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
};

const statOf = (path: string) => {
	try {
		return lstatSync(path);
	} catch {
		return null;
	}
};

async function rmQuiet(path: string): Promise<void> {
	try {
		await rm(path, { recursive: true, force: true });
	} catch {
		// Windows: a running exe can be renamed but not deleted; cleaned up on a later start.
	}
}

export function createUpdater(options: UpdaterOptions): Updater {
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const channel = options.channel ?? "stable";
	const keys = typeof options.publicKey === "string" ? [options.publicKey] : [...options.publicKey];
	const doFetch = options.fetch ?? fetch;
	const maxAttempts = options.maxAttempts ?? 2;
	const checkTimeoutMs = options.checkTimeoutMs ?? 30_000;
	const waitTimeoutSec = options.waitTimeoutSec ?? HELPER_WAIT_SEC;
	const { currentVersion, appName } = options;

	if (!isSemver(currentVersion)) throw new UpdateError("config_invalid", `currentVersion ${JSON.stringify(currentVersion)} is not semver`);
	if (keys.length === 0) throw new UpdateError("config_invalid", "at least one publicKey is required");
	const dataDir = options.dataDir ?? defaultDataDir(appName, platform);
	const statePath = join(dataDir, "state.json");
	const logPath = join(dataDir, "helper.log");
	/** Whoever makes it opens the app: the helper, or a launch made meanwhile. It holds that process, then OPENED. */
	const claimPath = `${statePath}.open`;
	/** The helper's own process, written by it. */
	const pidPath = `${statePath}.pid`;
	// Apart from state.json, which the next update writes over, and which decides what check() skips.
	const failurePath = join(dataDir, "failure.json");
	const stagingRoot = join(dataDir, "staging");
	/** What's downloaded and ready, for recall(). */
	const stagedPath = join(dataDir, "staged.json");
	/** What this run is downloading: confirm() leaves it alone. */
	let staging: string | undefined;
	/** One per update: a helper is only ever deleted by its own, or by itself. */
	const helperPath = (version: string) => join(dataDir, `apply-helper-${version}.${platform === "win32" ? "ps1" : "sh"}`);
	let turn: Promise<unknown> = Promise.resolve();
	/** confirm() and the start of the next update, one after the other: they share state.json and the backups' names. */
	function inTurn<T>(work: () => Promise<T>): Promise<T> {
		const mine = turn.then(work);
		turn = mine.catch(() => {});
		return mine;
	}

	// Read before anything moves: on Linux it's where the running file is now, and a rollback puts that one aside.
	const { execPath } = process;
	let cachedInstall: InstallLocation | undefined;
	function install(): InstallLocation {
		if (cachedInstall) return cachedInstall;
		if (!options.installPath && !isCompiledBinary()) {
			throw new UpdateError(
				"install_not_found",
				`not running from a compiled app (process.execPath is ${execPath}); pass installPath to override`,
			);
		}
		cachedInstall = locateInstall(options.installPath ?? execPath, platform, options.env ?? process.env);
		return cachedInstall;
	}

	/** Which artifact is ours. Not knowing the install (dev run): the plain key, apply() will refuse anyway. */
	function installKind(): InstallLocation["kind"] | undefined {
		try {
			return install().kind;
		} catch {
			return undefined;
		}
	}

	function quitApp(): unknown {
		if (options.quit) return options.quit();
		if (Bun.isMainThread) process.exit(0);
		// process.exit() inside a Bun Worker only ends the Worker; terminate the whole app.
		process.kill(process.pid, "SIGTERM");
	}

	/** `there`: macOS brings forward the one that's open, if there is one. */
	function relaunchArgv(loc: InstallLocation, args: string[] = [], how?: Relaunch, { links = [] as string[], there = false } = {}): string[] {
		if (options.relaunchCommand) return [...options.relaunchCommand, ...args];
		if (loc.kind === "app-bundle") return ["/usr/bin/open", ...(there ? [] : ["-n"]), ...(how ? ["-g"] : []), ...(how?.hidden ? ["-j"] : []), ...(links.length ? ["-a"] : []), loc.target, ...links, ...(args.length ? ["--args", ...args] : [])];
		return [loc.exe ?? loc.target, ...args];
	}
	/** What to run instead if nobody has touched the Mac since. */
	const inFront = (loc: InstallLocation, args: string[] | undefined, how: Relaunch | undefined) =>
		how?.frontSince && loc.kind === "app-bundle" ? { since: how.frontSince, argv: relaunchArgv(loc, args) } : undefined;

	async function check(opts: { signal?: AbortSignal } = {}): Promise<UpdateInfo | null> {
		const url = options.manifestUrl.replaceAll("{channel}", encodeURIComponent(channel));
		requireSecure(new URL(url), "manifest_invalid", "the manifest");
		// A server that accepts and never answers doesn't keep a check going forever.
		const limit = AbortSignal.timeout(checkTimeoutMs);
		let res: Response;
		let text: string;
		try {
			res = await doFetch(url, { headers: { "cache-control": "no-cache" }, signal: opts.signal ? AbortSignal.any([opts.signal, limit]) : limit });
			if (res.url) requireSecure(new URL(res.url), "manifest_invalid", "the manifest"); // a redirect
			if (!res.ok) throw new UpdateError("manifest_fetch_failed", `cannot fetch ${url}: HTTP ${res.status}`);
			text = await res.text();
		} catch (err) {
			if (err instanceof UpdateError) throw err;
			throw new UpdateError("manifest_fetch_failed", `cannot fetch ${url}: ${(err as Error).message}`, { cause: err });
		}
		if (text.length > MAX_MANIFEST_BYTES) throw new UpdateError("manifest_invalid", "update manifest is too large");

		return offered({ url, text });
	}

	/** What a feed has for this install. Null: nothing newer. `late`: it was on time when it was downloaded. */
	async function offered(feed: { url: string; text: string }, late = false): Promise<UpdateInfo | null> {
		const { url, text } = feed;
		// Nothing in the manifest is looked at before the signature is verified.
		const manifest = await parseSignedManifest(text, keys);
		if (manifest.name !== appName) {
			throw new UpdateError("name_mismatch", `manifest is for ${JSON.stringify(manifest.name)}, this app is ${JSON.stringify(appName)}`);
		}
		if (manifest.channel !== channel) {
			throw new UpdateError("channel_mismatch", `manifest is for channel ${JSON.stringify(manifest.channel)}, expected ${JSON.stringify(channel)}`);
		}
		// A feed that stopped being published, or someone replaying an old one to hold updates back.
		if (!late && manifest.expiresAt && Date.parse(manifest.expiresAt) < Date.now()) {
			throw new UpdateError("manifest_expired", `the update manifest expired on ${manifest.expiresAt}`);
		}
		// Strictly newer only: replaying an older signed manifest cannot downgrade.
		if (Bun.semver.order(manifest.version, currentVersion) <= 0) return null;

		const state = await readState(statePath);
		if (state?.phase === "rolled-back" && state.to === manifest.version) return null;

		const platformKey = platformKeyOf(platform, arch, installKind());
		const artifact = platformKey ? manifest.artifacts[platformKey] : undefined;
		if (!platformKey || !artifact) return null;

		const resolved = new URL(artifact.url, url);
		requireSecure(resolved, "manifest_invalid", "the artifact");
		// Delta patches (signed with the manifest): pick the one from our version.
		const patches = (manifest.patches as Record<string, Array<{ from: string; url: string; sha256: string; size: number }>> | undefined)?.[platformKey];
		const p = Array.isArray(patches) ? patches.find((x) => x?.from === currentVersion && typeof x.url === "string" && /^[0-9a-f]{64}$/.test(x.sha256) && Number.isSafeInteger(x.size)) : undefined;
		const patchUrl = p ? new URL(p.url, url) : null;
		if (patchUrl) requireSecure(patchUrl, "manifest_invalid", "the patch");
		return {
			version: manifest.version,
			currentVersion,
			channel,
			releasedAt: manifest.releasedAt,
			notes: manifest.notes,
			mandatory: manifest.minimumVersion ? Bun.semver.order(currentVersion, manifest.minimumVersion) < 0 : false,
			platformKey,
			artifact: { ...artifact, url: resolved.href },
			...(p && patchUrl ? { patch: { ...p, url: patchUrl.href } } : {}),
			manifest,
			feed,
		};
	}

	function planMoves(staged: Staged, loc: InstallLocation): PlannedMove[] {
		// Whatever the installed name: what the archive holds takes it.
		const replace = (dest: string, entry: string): PlannedMove => ({ src: join(staged.payloadDir, entry), dest, backup: `${dest}.kitop-old`, existed: true, via: `${dest}.kitop-new` });
		if (loc.kind === "app-bundle") {
			const apps = staged.entries.filter((e) => e.endsWith(".app"));
			if (apps.length !== 1 || staged.entries.length !== 1) {
				throw new UpdateError("layout_invalid", `macOS archive must contain exactly one top-level .app, found: ${staged.entries.join(", ") || "(nothing)"}`);
			}
			return [replace(loc.target, apps[0]!)];
		}
		const only = staged.entries.length === 1 ? statOf(join(staged.payloadDir, staged.entries[0]!)) : null;
		if (loc.kind === "app-folder") {
			const exe = basename(loc.exe!);
			const folder = only?.isDirectory() ? join(staged.payloadDir, staged.entries[0]!) : null;
			if (!folder || !statOf(join(folder, exe))?.isFile() || !statOf(join(folder, APP_FOLDER_MARKER))) {
				throw new UpdateError("layout_invalid", `archive must contain one app folder with the executable ${JSON.stringify(exe)} in it, found: ${staged.entries.join(", ") || "(nothing)"}`);
			}
			return [replace(loc.target, staged.entries[0]!)];
		}
		if (loc.kind === "appimage") {
			if (!only?.isFile() || !(only.mode & 0o111)) {
				throw new UpdateError("layout_invalid", `archive must contain one executable file (the AppImage), found: ${staged.entries.join(", ") || "(nothing)"}`);
			}
			return [replace(loc.target, staged.entries[0]!)];
		}
		const exe = basename(loc.target);
		// A folder can't replace an executable: the archive is for an app folder, and this isn't one.
		if (only?.isDirectory()) {
			throw new UpdateError("layout_invalid", `archive holds the folder ${JSON.stringify(staged.entries[0])}, but ${loc.dir} is not an app folder from the build (no ${APP_FOLDER_MARKER}): install the new version by hand`);
		}
		if (staged.entries.includes(exe)) return staged.entries.map((e) => replace(join(loc.dir, e), e));
		// Single-file archive: it is the executable, whatever the installed name.
		if (staged.entries.length === 1) return [replace(loc.target, staged.entries[0]!)];
		throw new UpdateError("layout_invalid", `archive must contain the executable ${JSON.stringify(exe)} at its top level, found: ${staged.entries.join(", ") || "(nothing)"}`);
	}

	async function validatePayload(staged: Staged): Promise<void> {
		if (staged.entries.length === 0) throw new UpdateError("layout_invalid", "archive is empty");
		let loc: InstallLocation;
		try {
			loc = install();
		} catch {
			return; // Can't know the install layout (dev run); apply() will re-check.
		}
		const moves = planMoves(staged, loc);
		if (loc.kind === "app-bundle") {
			const app = moves[0]!.src;
			if (!(await exists(join(app, "Contents", "MacOS"))) || !(await exists(join(app, "Contents", "Info.plist")))) {
				throw new UpdateError("layout_invalid", `${basename(app)} is not an app bundle (missing Contents/MacOS or Contents/Info.plist)`);
			}
			if (process.platform === "darwin" && platform === "darwin") await verifyMacUpdate(loc.target, app);
		}
		if (loc.kind === "executable" && process.platform === "win32" && platform === "win32") {
			await verifyWindowsUpdate(loc.target, codeFiles(moves.map((m) => m.src)));
		}
	}

	const readStaged = async (): Promise<{ version: string; url: string; text: string } | null> => {
		const kept = await Bun.file(stagedPath).json().catch(() => null);
		return isSemver(kept?.version) && typeof kept.url === "string" && typeof kept.text === "string" ? kept : null;
	};
	/** The folders of the other versions. */
	async function dropStaged(...but: (string | undefined)[]): Promise<void> {
		for (const name of await readdir(stagingRoot).catch(() => [])) if (!but.includes(name)) await rmQuiet(join(stagingRoot, name));
	}

	async function download(info: UpdateInfo, opts: DownloadOptions = {}): Promise<Staged> {
		const staged = await stage(info, opts, doFetch);
		if (info.feed) await writeJson(stagedPath, { version: info.version, ...info.feed });
		await dropStaged(info.version);
		return staged;
	}

	async function recall(): Promise<Staged | null> {
		const kept = await readStaged();
		if (!kept) return null;
		const offline = (async () => {
			throw new Error("offline");
		}) as unknown as typeof fetch;
		try {
			const info = await offered({ url: kept.url, text: kept.text }, true);
			if (info?.version === kept.version) return await stage(info, {}, offline);
		} catch {
			// Not whole any more, or not for this install.
		}
		await rmQuiet(stagedPath);
		await rmQuiet(join(stagingRoot, kept.version));
		return null;
	}

	async function stage(info: UpdateInfo, opts: DownloadOptions, doFetch: typeof fetch): Promise<Staged> {
		// An install that can't be replaced fails now, not after the download.
		if (installKind()) await assertWritable(install());
		const stopIfAborted = () => {
			if (opts.signal?.aborted) throw new UpdateError("aborted", "download aborted");
		};
		stopIfAborted();
		const stagingDir = (staging = join(stagingRoot, info.version));
		await mkdir(stagingDir, { recursive: true });
		await dropStaged(info.version, (await readStaged())?.version); // the one that's ready stays until this one is

		// Delta first (app bundles and folders): rebuild the new app from the installed one; any
		// failure (installed copy modified, bad patch, I/O) falls back to the full archive.
		if (info.patch) {
			try {
				const loc = install();
				if (loc.kind === "app-bundle" || loc.kind === "app-folder") {
					const step = { patch: true, total: info.patch.size };
					const patchPath = join(stagingDir, "update.sdpatch");
					opts.onStep?.({ phase: "downloading", ...step });
					if (await hasVerifiedFile(patchPath, info.patch)) {
						opts.onProgress?.({ received: info.patch.size, total: info.patch.size, fraction: 1 });
					} else {
						await downloadVerified(info.patch.url, patchPath, info.patch, { fetch: doFetch, signal: opts.signal, onProgress: opts.onProgress });
					}
					stopIfAborted();
					opts.onStep?.({ phase: "verifying", ...step });
					const payloadDir = join(stagingDir, "payload");
					await rmQuiet(payloadDir);
					const { applyTreePatch } = await import("./delta.ts");
					const r = applyTreePatch(await Bun.file(patchPath).bytes(), loc.target, join(payloadDir, basename(loc.target)));
					const staged: Staged = { info, stagingDir, archivePath: patchPath, payloadDir, entries: [basename(loc.target)], delta: { files: r.files, bytes: info.patch.size } };
					await validatePayload(staged);
					stopIfAborted();
					return staged;
				}
			} catch {
				stopIfAborted();
				// fall through to the full archive
			}
		}

		const step = { patch: false, total: info.artifact.size };
		const archivePath = join(stagingDir, `update.${info.artifact.format}`);
		opts.onStep?.({ phase: "downloading", ...step });
		if (await hasVerifiedFile(archivePath, info.artifact)) {
			opts.onProgress?.({ received: info.artifact.size, total: info.artifact.size, fraction: 1 });
		} else {
			await downloadVerified(info.artifact.url, archivePath, info.artifact, { fetch: doFetch, signal: opts.signal, onProgress: opts.onProgress });
		}

		stopIfAborted();
		opts.onStep?.({ phase: "verifying", ...step });
		const payloadDir = join(stagingDir, "payload");
		await rmQuiet(payloadDir);
		await extractArchive(archivePath, info.artifact.format, payloadDir, platform);
		stopIfAborted();
		const entries = (await readdir(payloadDir)).filter((n) => n !== ".DS_Store" && !n.startsWith("._")).sort();
		const staged: Staged = { info, stagingDir, archivePath, payloadDir, entries };
		await validatePayload(staged);
		stopIfAborted();
		return staged;
	}

	async function assertWritable(loc: InstallLocation): Promise<void> {
		if (loc.dir.includes("/AppTranslocation/")) {
			throw new UpdateError("not_writable", "the app is running translocated (quarantined, read-only); move it to /Applications first");
		}
		// An app folder is renamed in its parent, then deleted once the new version is healthy: both have to be ours.
		for (const dir of loc.kind === "app-folder" ? [loc.dir, loc.target] : [loc.dir]) {
			const probe = join(dir, `.update-probe-${process.pid}-${Date.now()}`);
			try {
				await Bun.write(probe, "");
				await rm(probe, { force: true });
			} catch (err) {
				throw new UpdateError("not_writable", `install directory ${dir} is not writable by this user`, { cause: err });
			}
		}
	}

	async function apply(staged: Staged, opts: ApplyOptions = {}): Promise<ApplyHandle> {
		const handle = await inTurn(() => launchHelper(staged, opts));
		// Out of its turn: a clean quit waits for confirm().
		if (!opts.dryRun && opts.quit !== false) await quitApp();
		return handle;
	}

	async function plan(staged: Staged) {
		const loc = install();
		await assertWritable(loc);
		const moves = planMoves(staged, loc);
		for (const m of moves) {
			if (!(await exists(m.src))) throw new UpdateError("layout_invalid", `staged file missing: ${m.src}`);
			m.existed = await exists(m.dest);
		}
		return { loc, moves };
	}

	async function launchHelper(staged: Staged, opts: ApplyOptions): Promise<ApplyHandle> {
		const { loc, moves } = await plan(staged);
		await mkdir(dataDir, { recursive: true });

		const base = {
			from: currentVersion,
			to: staged.info.version,
			attempts: 0,
			platform,
			moves,
			stagingDir: staged.stagingDir,
			updatedAt: new Date().toISOString(),
			...(opts.relaunch && { relaunches: true }),
			waitsFor: opts.waitForPid ?? process.pid,
		};
		const json = (s: UpdateState) => JSON.stringify(s);
		const how = typeof opts.relaunch === "object" ? opts.relaunch : undefined;
		const helper: HelperPlan = {
			waitPid: base.waitsFor,
			waitTimeoutSec,
			moves,
			statePath,
			logPath,
			appliedJson: json({ ...base, phase: "applied" }),
			failedTimeoutJson: json({ ...base, phase: "failed", code: "quit_timeout", error: "timed out waiting for the app to exit" }),
			failedSwapJson: json({ ...base, phase: "failed", code: "swap_failed", error: "swap failed; previous version restored (see helper.log)" }),
			relaunch: opts.relaunch ? relaunchArgv(loc, opts.relaunchArgs, how) : null,
			inFront: inFront(loc, opts.relaunchArgs, how),
			relaunchCwd: loc.dir,
			claimPath,
		};
		const isWin = platform === "win32";
		const scriptPath = helperPath(staged.info.version);
		// A BOM: without one Windows PowerShell reads the script as ANSI, and a path like C:\Users\Éric breaks.
		await Bun.write(scriptPath, isWin ? `\uFEFF${renderPs1Helper(helper)}` : renderShHelper(helper));
		if (!isWin) await chmod(scriptPath, 0o700);
		const command = helperCommand(platform, scriptPath);
		if (opts.dryRun) return { scriptPath, command, moves };

		await recordFailure(); // written over next
		for (const path of [claimPath, pidPath, `${statePath}.next`]) await rm(path, { force: true }); // an earlier update's
		// Must be written before spawning: the helper may finish before we get to run again.
		await writeState(statePath, { ...base, phase: "applying" });
		let started;
		try {
			started = await startHelper(command);
		} catch (err) {
			await clearState(statePath);
			throw new UpdateError("helper_failed", `cannot start update helper: ${(err as Error).message}`, { cause: err });
		}
		return { scriptPath, command, moves, ...started };
	}

	/** Starts a command that outlives the app. */
	async function startHelper(command: string[], cwd?: string): Promise<{ pid: number; exited?: Promise<number> }> {
		if (platform !== "win32") {
			const proc = Bun.spawn(command, { detached: true, stdio: ["ignore", "ignore", "ignore"], cwd });
			proc.unref();
			return { pid: proc.pid, exited: proc.exited };
		}
		const launcher = Bun.spawn(windowsLauncher(command, cwd), { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		const [code, out, err] = await Promise.all([launcher.exited, new Response(launcher.stdout).text(), new Response(launcher.stderr).text()]);
		const pid = Number(out.trim());
		if (code !== 0 || !pid) throw new Error(err.trim() || `PowerShell exited with ${code}`);
		return { pid };
	}

	/** Windows: an antivirus holds a program that was just written, for a moment. */
	async function move(from: string, to: string): Promise<void> {
		for (let tries = 0; ; tries++)
			try {
				return await rename(from, to);
			} catch (err) {
				if (platform !== "win32" || tries === 20 || !["EBUSY", "EPERM", "EACCES"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
				await Bun.sleep(100);
			}
	}

	/** The new file is still on its way: the helper hadn't come to its rename. */
	const waits = async (m: Move) => (await exists(m.src)) || (!!m.via && (await exists(m.via)));

	/** False when one of the previous files is nowhere, and then nothing has moved. */
	async function restoreBackups(moves: Move[]): Promise<boolean> {
		const back: Move[] = [];
		const untouched: Move[] = [];
		for (const m of moves) {
			const saved = await exists(m.backup);
			// Its backup is made ahead, but without `via` the new file can be there in part.
			if ((await exists(m.dest)) && (await waits(m)) && (m.via || !saved)) untouched.push(m);
			else if (m.existed && !saved) return false;
			else back.push(m);
		}
		for (const m of untouched) await rmQuiet(m.backup);
		for (const m of back.reverse()) {
			const bad = `${m.dest}.kitop-bad`;
			await rmQuiet(bad);
			// Rename rather than delete: works for a running exe on Windows too.
			if (await exists(m.dest)) await move(m.dest, bad);
			if (await exists(m.backup)) await move(m.backup, m.dest);
			await rmQuiet(bad);
		}
		return true;
	}

	async function cleanupLeftovers(moves: Move[], backups: boolean): Promise<void> {
		for (const m of moves) {
			await rmQuiet(`${m.dest}.kitop-bad`);
			if (m.via) await rmQuiet(m.via);
			if (backups) await rmQuiet(m.backup);
		}
	}

	async function allInPlace(moves: Move[]): Promise<boolean> {
		for (const m of moves) if (!(await exists(m.dest)) || (await waits(m))) return false;
		return true;
	}

	/** Before the machine started: no process is from then. */
	const beforeBoot = (at: string) => Date.now() - os.uptime() * 1000 > Date.parse(at);

	/** The helper says which process it is. It gives up on an app that doesn't quit, but its own work can take long, on a
	 *  slow disk or a machine that slept: past that time, that process has to be a helper still. */
	async function helperMayRun({ updatedAt, to }: UpdateState): Promise<boolean> {
		if (beforeBoot(updatedAt)) return false;
		const pid = Number(await Bun.file(pidPath).text().catch(() => ""));
		if (pid && !alive(pid)) return false;
		return Date.now() - Date.parse(updatedAt) <= (waitTimeoutSec + 60) * 1000 || (!!pid && runs(pid, helperPath(to)));
	}

	/** state.json, and whether a helper is at it. */
	async function current(): Promise<{ state: UpdateState | null; busy: boolean }> {
		const state = await readState(statePath);
		if (state?.phase !== "applying") return { state, busy: false };
		const busy = await helperMayRun(state);
		return { state: busy ? state : await readState(statePath), busy }; // gone: it can have finished meanwhile
	}

	function claim(): boolean {
		let fd: number;
		try {
			fd = openSync(claimPath, "wx");
		} catch {
			return false;
		}
		try {
			writeSync(fd, String(process.pid));
		} catch {
			// A full disk: claimed, without a name.
		}
		closeSync(fd);
		return true;
	}

	/** Whoever has claimed it opens the app, or has: it didn't die in between. */
	async function claimHolds(): Promise<boolean> {
		const by = Number(await Bun.file(claimPath).text().catch(() => ""));
		return !by || alive(by);
	}

	/** The renames a helper that stopped had left. False: it hadn't come to them, the new files may not be whole. */
	async function finishSwap(moves: Move[], startedAt: string): Promise<boolean> {
		if ((await readState(`${statePath}.next`))?.updatedAt !== startedAt) return false; // the last thing it writes before them
		try {
			for (const m of moves) {
				if (!m.via || !(await exists(m.via))) continue;
				if ((await exists(m.dest)) && !(await exists(m.backup))) await move(m.dest, m.backup);
				await rm(m.dest, { recursive: true, force: true });
				await move(m.via, m.dest);
			}
		} catch {
			// What's in place says it.
		}
		return allInPlace(moves);
	}

	async function giveWay(launch: LaunchAsked = {}): Promise<boolean> {
		let { state, busy } = await current();
		if (!state || state.from === state.to || (state.from !== currentVersion && state.to !== currentVersion)) return false;
		let mine = false;
		const meanwhile = state.phase === "applying";
		if (meanwhile) {
			const until = Date.now() + (launch.atMostMs ?? 5000);
			let stopped = 0;
			for (let gone = 0; ; await Bun.sleep(50)) {
				({ state, busy } = await current());
				if (!state && gone++ < 20) continue; // on Windows, between two of its versions
				if (state?.phase !== "applying") break;
				mine ||= claim();
				if (busy) {
					// Until it comes to the renames. Its number can be another process's, once it has quit.
					const open = !!state.waitsFor && alive(state.waitsFor) && !(await exists(`${statePath}.next`));
					// Once the app has quit, its files are neither version's until the helper is done: however long, nothing opens.
					if (!open || (!launch.single && Date.now() < until)) continue;
					// The app is open, its files whole: this one opens too.
					if (mine) await rm(claimPath, { force: true });
					if ((await readState(statePath))?.phase === "applying") return false;
					mine = claim(); // it finished right then, and left the app to this one
				} else {
					// The helper stopped. One launch puts that right, in rollbackIfNeeded(); the others wait for what comes of it.
					if (mine || Date.now() > (stopped ||= Date.now() + 10_000)) return false;
					if (!(await claimHolds())) await rm(claimPath, { force: true });
				}
			}
			if (!state) return false;
		} else if (state.phase === "applied" && state.to === currentVersion) {
			// Right before the helper opened it: it doesn't any more.
			if (state.relaunches && state.attempts === 0 && claim()) await rm(join(dataDir, SCENE_FILE), { force: true });
			return false;
		} else {
			// Started from the old files, right before they were replaced. Later, it's that version put back by hand.
			const written = statOf(statePath)?.mtimeMs ?? 0;
			if (state.phase !== "applied" || Date.now() - written > JUST_REPLACED_MS) return false;
			mine = claim();
		}
		await rm(join(dataDir, SCENE_FILE), { force: true }); // the user came for the app: it doesn't open behind
		const there = !mine && !!state.relaunches && (await claimHolds()); // the helper is opening it, or has
		const installed = state.phase === "applied" ? state.to : state.from;
		if (installed === currentVersion && !there) return false;
		const args = launch.args ?? [];
		console.log(`[shell] opened while ${state.to} was being installed: ${installed} opens instead`);
		// Already there, it comes forward and gets what this launch was for.
		if (!there || launch.single || args.length || install().kind === "app-bundle") await reopen({ args, links: launch.links?.(), there, waitForPid: launch.waitForPid });
		if (mine) await Bun.write(claimPath, OPENED).catch(() => {});
		if (launch.waitForPid === undefined) await quitApp();
		return true;
	}

	async function rollbackIfNeeded(): Promise<boolean> {
		let { state, busy } = await current();
		if (!state) return false;
		if (state.phase === "applying") {
			const { moves, from, to, updatedAt } = state;
			const isNew = to === currentVersion;
			// The machine stopped once this version was started on, before the helper could say so. With several
			// files, some can still be the previous version's, or be missing: what the helper had left to do.
			let done = isNew && (await allInPlace(moves));
			if (!done && busy) return false;
			done ||= isNew && (await finishSwap(moves, updatedAt));
			if (!done) {
				// Then all of the previous version. The backups are this update's once a new file has moved.
				const started = (await present(moves.map((m) => m.src))) < moves.length && (await present(moves.map((m) => m.backup))) > 0;
				const restored = started && (isNew || from === currentVersion) && (await restoreBackups(moves));
				// Or at least nothing missing.
				if (!restored) for (const m of moves) if (!(await exists(m.dest)) && (await exists(m.backup))) await move(m.backup, m.dest);
				await writeState(statePath, { ...state, phase: "failed", code: "helper_stopped", error: "update helper did not finish", updatedAt: new Date().toISOString() });
				return restored && isNew;
			}
			state = { ...state, phase: "applied" };
		}
		if (state.phase === "failed" || state.phase === "rolled-back") {
			await cleanupLeftovers(state.moves, false);
			return false;
		}
		// phase === "applied"
		if (state.to !== currentVersion) return false;
		// Opened twice: the start that was counted hasn't failed, it's still there.
		const { launch } = state;
		if (launch && launch !== process.pid && !beforeBoot(state.updatedAt) && alive(launch)) return false;
		const attempts = state.attempts + 1;
		if (attempts < maxAttempts) {
			await writeState(statePath, { ...state, attempts, launch: process.pid, updatedAt: new Date().toISOString() });
			return false;
		}
		const restored = await restoreBackups(state.moves);
		await writeState(statePath, {
			...state,
			attempts,
			phase: restored ? "rolled-back" : "failed",
			code: restored ? "rolled_back" : "rollback_failed",
			error: restored
				? `${state.to} did not confirm a healthy start after ${attempts} launches; restored ${state.from}`
				: `${state.to} is unhealthy but no backup of ${state.from} was found`,
			updatedAt: new Date().toISOString(),
		});
		return restored;
	}

	const confirm = () => inTurn(cleanUp);
	async function cleanUp(): Promise<void> {
		const state = await readState(statePath);
		/** Not the next update's, which another process of the app can have started while the backups were deleted. */
		const clearOwn = async () => {
			const now = await readState(statePath);
			if (now?.to === state?.to && now?.phase === state?.phase) await clearState(statePath);
		};
		if (state?.phase === "applied" && state.to === currentVersion) {
			await cleanupLeftovers(state.moves, true);
			await rmQuiet(state.stagingDir);
			for (const path of [helperPath(state.to), claimPath, pidPath]) await rmQuiet(path);
			await clearOwn();
		} else if (state?.phase === "rolled-back" || state?.phase === "failed") {
			// Running the previous version healthily. Keep a rolled-back state so check() skips that version.
			await cleanupLeftovers(state.moves, false);
			// The app didn't quit in time: nothing was touched, it's as ready as before.
			if (state.stagingDir !== staging && state.code !== "quit_timeout") await rmQuiet(state.stagingDir);
			for (const path of [helperPath(state.to), claimPath, pidPath]) await rmQuiet(path);
			if (state.phase === "failed") {
				await recordFailure();
				await clearOwn();
			}
		}
		// Settled by this version running well. A newer one's isn't.
		const last = await readFailure(failurePath);
		if (last && Bun.semver.order(last.version, currentVersion) <= 0) await clearFailure(failurePath);
	}

	/** From state.json to failure.json, once: a failure that was dismissed doesn't come back from there. */
	let recording: Promise<void> | undefined;
	const recordFailure = () => (recording ??= record().finally(() => (recording = undefined)));
	async function record(): Promise<void> {
		const state = await readState(statePath);
		if (!state || state.recorded || (state.phase !== "failed" && state.phase !== "rolled-back")) return;
		await writeFailure(failurePath, {
			version: state.to,
			// Without a code: written by a version of the app from before there was one.
			code: state.code ?? (state.phase === "rolled-back" ? "rolled_back" : "swap_failed"),
			message: state.error ?? "",
			date: state.updatedAt,
		});
		await writeState(statePath, { ...state, recorded: true });
	}

	async function failure(): Promise<UpdateFailure | null> {
		await recordFailure();
		const last = await readFailure(failurePath);
		if (!last) return null;
		const order = Bun.semver.order(last.version, currentVersion);
		// That version or a newer one runs, by an update or installed by hand: nothing left to say. Unless
		// it runs for want of a previous one to put back.
		return order > 0 || (order === 0 && last.code === "rollback_failed") ? last : null;
	}

	async function dismissFailure(): Promise<void> {
		await recordFailure();
		await clearFailure(failurePath);
	}

	async function restart(opts: { quit?: boolean; args?: string[]; waitForPid?: number; relaunch?: Relaunch } = {}): Promise<void> {
		await reopen(opts);
		if (opts.quit !== false) await quitApp();
	}

	/** Once this process is gone. */
	async function reopen(opts: { args?: string[]; links?: string[]; there?: boolean; waitForPid?: number; relaunch?: Relaunch }): Promise<void> {
		const loc = install();
		const argv = relaunchArgv(loc, opts.args, opts.relaunch, opts);
		const pid = opts.waitForPid ?? process.pid;
		const command =
			platform === "win32"
				? [
						helperCommand("win32", "")[0]!,
						"-NoProfile",
						"-NonInteractive",
						"-WindowStyle",
						"Hidden",
						"-Command",
						`while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep -Milliseconds 100 }; Start-Process -FilePath ${psQuote(argv[0]!)}${argv.length > 1 ? ` -ArgumentList @(${argv.slice(1).map(psQuote).join(", ")})` : ""}`,
					]
				: ["/bin/sh", "-c", `while kill -0 ${pid} 2>/dev/null; do sleep 0.1; done; ${shLaunch(argv, inFront(loc, opts.args, opts.relaunch))}`];
		await startHelper(command, loc.dir);
	}

	return {
		dataDir,
		channel,
		check,
		download,
		recall,
		assertReady: async (staged) => void (await plan(staged)),
		apply,
		confirm,
		giveWay,
		rollbackIfNeeded,
		status: () => readState(statePath),
		failure,
		dismissFailure,
		restart,
		install,
	};
}

export { canonicalize, signManifest, verifyManifestSignature, parseSignedManifest, validateManifest, SIGNATURE_CONTEXT } from "./manifest.ts";
export { APP_FOLDER_MARKER, defaultDataDir, locateInstall, platformKeyOf } from "./platform.ts";
export { createArchive, extractArchive } from "./archive.ts";
