// `update.moveToApplications`, macOS. An update replaces the app where it stands, and an app opened
// from its .dmg, or run by macOS at an App Translocation address, stands on a read-only disk: it can
// never be replaced. At launch it goes to Applications instead, and opens again from there.
import { dlopen, FFIType, ptr, read } from "bun:ffi";
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cstr } from "../ffi.ts";
import { appDirs } from "../os.ts";
import type { UpdateConfig } from "../types.ts";
import { shQuote } from "./helper.ts";
import { createUpdater } from "./index.ts";
import { isSemver } from "./manifest.ts";
import { locateInstall } from "./platform.ts";
import { runTool, verifyMacUpdate, type Run } from "./signature.ts";

export interface MovingApp {
	/** The build names the bundle `<appName>.app`: that's its name in Applications too. */
	appName: string;
	identifier: string;
	version: string;
	update: UpdateConfig;
	/** What this launch was given, for the next one. */
	args: string[];
	/** The links and documents the system opens it with, for the next one too. Asked for as the last thing before it leaves. */
	opened?: () => string[];
}

/** For the tests, which never touch the real folders nor open an app. */
export interface MoveSeams {
	platform?: NodeJS.Platform;
	execPath?: string;
	folders?: string[];
	dataDir?: string;
	/** Instead of /usr/bin/open. */
	open?: string;
	quit?: () => unknown;
	waitForPid?: number;
	exec?: Run;
}

interface Bundle {
	path: string;
	identifier: string;
	version: string;
	executable: string;
}

/** Back at the wrong place this soon after leaving: opening the other copy brought this one back. */
const RETURN_MS = 60_000;
/** That many times, and this version stays where it is. */
const MAX_RETURNS = 2;
/** A copy still there after this long was cut short: nobody is making it any more. */
const STALE_COPY_MS = 60 * 60_000;
/** Another launch of this app, moving it too, has this long to be done. */
const TURN_MS = 60_000;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Asked, not tried with a file: that would leave traces, and macOS can prompt for a folder such as Downloads. */
function writable(path: string): boolean {
	try {
		accessSync(path, constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/** Whether an update could take this bundle's place. */
const replaceable = (app: string) => !app.includes("/AppTranslocation/") && writable(dirname(app)) && writable(app);

function takesNewApps(folder: string): boolean {
	const stat = statSync(folder, { throwIfNoEntry: false });
	return stat ? stat.isDirectory() && writable(folder) : writable(dirname(folder)); // ~/Applications may not be there yet
}

/** What the bundle says it is. Null when it can't be read. */
async function bundleAt(path: string, exec: Run): Promise<Bundle | null> {
	const { code, out } = await exec(["/usr/bin/plutil", "-convert", "json", "-o", "-", join(path, "Contents/Info.plist")]);
	if (code !== 0) return null;
	try {
		const { CFBundleIdentifier: identifier, CFBundleShortVersionString: version, CFBundleExecutable: executable } = JSON.parse(out);
		return typeof identifier === "string" && isSemver(version) && typeof executable === "string" ? { path, identifier, version, executable } : null;
	} catch {
		return null;
	}
}

const system = () =>
	dlopen("/usr/lib/libSystem.B.dylib", {
		renamex_np: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.i32 },
		proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
		proc_pidpath: { args: [FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		__error: { args: [], returns: FFIType.ptr },
	}).symbols;

/** The processes running this file. By the kernel's word: `ps` says what a process calls itself. */
function pidsOf(file: string): number[] {
	const { proc_listallpids, proc_pidpath } = system();
	const pids = new Int32Array(proc_listallpids(null, 0) + 256); // some more may start meanwhile
	const count = proc_listallpids(ptr(pids), pids.byteLength);
	const path = Buffer.alloc(4096);
	return [...pids.subarray(0, Math.max(0, count))].filter((pid) => {
		const length = proc_pidpath(pid, ptr(path), path.length);
		return length > 0 && path.toString("utf8", 0, length) === file;
	});
}

/**
 * Whether this user has the app open. Another account's processes don't count, for its copy can't be
 * brought forward here. Nor does `<app> --mcp`, which an agent's client keeps running without the app.
 */
async function isOpen(app: Bundle, exec: Run): Promise<boolean> {
	const file = join(app.path, "Contents/MacOS", app.executable);
	if (!statSync(file, { throwIfNoEntry: false })) return false;
	const pids = pidsOf(realpathSync(file));
	if (!pids.length) return false;
	const { out } = await exec(["/bin/ps", "-ww", "-o", "uid=,args=", "-p", pids.join()]);
	return out.split("\n").some((line) => Number(/^\s*(\d+)\s/.exec(line)?.[1]) === process.getuid!() && !/ --mcp( |$)/.test(line));
}

/** Quarantined, and not put there by the user in the Finder (0x0100): macOS would run it translocated. */
async function opensTranslocated(app: string, exec: Run): Promise<boolean> {
	const { code, out } = await exec(["/usr/bin/xattr", "-p", "com.apple.quarantine", app]);
	return code === 0 && !(parseInt(out, 16) & 0x0100);
}

const signedLike = (mine: string, other: string, exec: Run) => verifyMacUpdate(mine, other, exec).then(() => true, () => false);

/** One launch of this app decides and moves at a time. The lock is the kernel's, on the app's data folder: it goes when this process does. */
async function takeTurn(data: string): Promise<() => void> {
	const O_EXLOCK = 0x20;
	mkdirSync(data, { recursive: true });
	for (const end = Date.now() + TURN_MS; ; await Bun.sleep(50)) {
		try {
			const lock = openSync(data, constants.O_RDONLY | constants.O_NONBLOCK | O_EXLOCK);
			return () => closeSync(lock);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
			if (Date.now() > end) throw new Error("another launch of it is still at it");
		}
	}
}

/** Throws unless what's at `path` is still the app it was decided to replace, and nobody has opened it. */
async function sameAsDecided(replacing: Bundle, path: string, exec: Run): Promise<void> {
	if (await isOpen({ ...replacing, path }, exec)) throw new Error(`${replacing.path} was opened meanwhile`);
	const now = lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ? await bundleAt(path, exec) : null;
	if (now?.identifier !== replacing.identifier || now.version !== replacing.version) throw new Error(`${replacing.path} changed meanwhile`);
}

/**
 * The whole app at `path`, or nothing. It's copied and checked in a folder only this user can enter,
 * then takes its place in one step: the app that was there is never missing, a link is never
 * followed, and what appeared there meanwhile is never overwritten.
 */
async function putInPlace(from: string, path: string, identifier: string, replacing: Bundle | undefined, exec: Run): Promise<void> {
	const tool = async (...argv: string[]) => {
		const { code, out } = await exec(argv);
		if (code !== 0) throw new Error(`${argv[0]} failed: ${out.trim() || `exit code ${code}`}`);
	};
	const folder = dirname(path);
	const prefix = `.${identifier}.move-`;
	await mkdir(folder, { recursive: true });
	const temporary = await mkdtemp(join(folder, prefix));
	let ours = true;
	try {
		const copy = join(temporary, "copy.app");
		await tool("/usr/bin/ditto", "--noqtn", from, copy);
		// ditto keeps the attribute all the same. -s: a link in the app, not what it points to.
		const unquarantine = ["/usr/bin/xattr", "-drs", "com.apple.quarantine", copy];
		if ((await exec(unquarantine)).code !== 0) {
			await tool("/bin/chmod", "-R", "u+w", copy); // a file the app ships read-only
			await tool(...unquarantine);
		}
		await tool("/usr/bin/codesign", "--verify", "--deep", "--strict", copy);
		if (replacing) await sameAsDecided(replacing, path, exec);
		const { renamex_np, __error } = system();
		const [RENAME_SWAP, RENAME_EXCL] = [2, 4];
		const { ino } = lstatSync(copy);
		if (renamex_np(cstr(copy), cstr(path), replacing ? RENAME_SWAP : RENAME_EXCL) !== 0) throw new Error(`can't put it at ${path} (errno ${read.i32(__error()!)})`);
		// Between that last look and the swap, something else can have come: an installer, an update.
		if (replacing)
			await sameAsDecided(replacing, copy, exec).catch(async (error) => {
				const back = [RENAME_SWAP, RENAME_EXCL].some((flag) => renamex_np(cstr(copy), cstr(path), flag) === 0);
				const left = lstatSync(copy, { throwIfNoEntry: false });
				if (back && (!left || left.ino === ino)) throw error;
				// Not back, or yet another one was there: only our own copy is ours to delete.
				ours = false;
				const kept = join(folder, `.${identifier}.kept-${basename(temporary).slice(prefix.length)}`);
				await rename(temporary, kept);
				throw new Error(`${messageOf(error)}, and what was there is kept in ${kept}`);
			});
	} finally {
		if (ours) await rm(temporary, { recursive: true, force: true }).catch(() => {}); // the replaced app went there
	}
	for (const name of await readdir(folder).catch(() => [])) {
		const left = join(folder, name);
		if (!name.startsWith(prefix) || Date.now() - (statSync(left, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) <= STALE_COPY_MS) continue;
		// A copy that was stopped. Stopped right after the swap, it can have an app that came there meanwhile.
		// Its identifier alone is asked for: another app's version can be anything, and plutil's JSON takes no date.
		const info = join(left, "copy.app/Contents/Info.plist");
		const { code, out } = await exec(["/usr/libexec/PlistBuddy", "-c", "Print :CFBundleIdentifier", info]);
		if (!existsSync(info) || (code === 0 && out.trim() === identifier)) await rm(left, { recursive: true, force: true }).catch(() => {});
	}
}

/** Kept in the app's data when it leaves, and deleted once it runs from a place where it can stay. */
interface Departure {
	version: string;
	at: number;
	returns: number;
	/** The system refused to open the other one. */
	opens?: false;
}

function lastDeparture(file: string, version: string): Departure | null {
	try {
		const last = JSON.parse(readFileSync(file, "utf8")) as Departure;
		return last.version === version && Number.isFinite(last.at) && Number.isInteger(last.returns) ? last : null;
	} catch {
		return null;
	}
}

/** Before the server and any window. True: the app opens from Applications once this process has left. */
export async function moveToApplications(app: MovingApp, seams: MoveSeams = {}): Promise<boolean> {
	if ((seams.platform ?? process.platform) !== "darwin") return false;
	const { kind, target } = locateInstall(seams.execPath ?? process.execPath, "darwin");
	if (kind !== "app-bundle") return false;
	const departure = join(seams.dataDir ?? appDirs(app.identifier).data, ".move-to-applications");
	const exec = seams.exec ?? runTool;
	let done = () => {};
	try {
		if (replaceable(target)) {
			rmSync(departure, { force: true });
			return false;
		}
		done = await takeTurn(dirname(departure));
		const here = realpathSync(target);
		const mine = await bundleAt(here, exec);
		if (mine?.identifier !== app.identifier) throw new Error(`its Info.plist doesn't say ${app.identifier} and a semver version`);

		/** `again`: a process of its own. Otherwise the one that's there comes forward. */
		const reopen = async (path: string, again: boolean) => {
			const folder = await mkdtemp(join(tmpdir(), "kitop-open-")); // this account's only
			const script = join(folder, "open.sh");
			const opens = (links: string[]) => {
				const open = (what: string) => [seams.open ?? "/usr/bin/open", ...(again ? ["-n"] : []), ...(links.length ? ["-a"] : []), what, ...links, ...(again && app.args.length ? ["--args", ...app.args] : [])].map(shQuote).join(" ");
				// It doesn't open, for this macOS is too old for it or something else: this one comes back, to stay.
				const stay = JSON.stringify({ version: app.version, at: Date.now(), returns: MAX_RETURNS, opens: false } satisfies Departure);
				const back = again ? ` || { printf %s ${shQuote(stay)} >${shQuote(departure)}; ${open(target)}; }` : "";
				writeFileSync(`${script}.new`, `rm -rf ${shQuote(folder)}\n${open(path)}${back}\n`);
				renameSync(`${script}.new`, script);
			};
			try {
				opens([]);
				// Once this process is gone: they share their data, and maybe a single-instance lock.
				await createUpdater({ manifestUrl: app.update.manifestUrl, publicKey: app.update.publicKey, currentVersion: app.version, appName: app.identifier, installPath: path, relaunchCommand: ["/bin/sh", script] })
					.restart({ waitForPid: seams.waitForPid, quit: false });
			} catch (error) {
				await rm(folder, { recursive: true, force: true });
				throw error;
			}
			// It leaves for sure, so the links are for the other one. Taken before, they'd be lost if it stayed.
			const links = app.opened?.() ?? [];
			try {
				if (links.length) opens(links);
			} catch (error) {
				// Not which ones: one can have the code of a sign-in.
				console.error(`[shell] ${path} opens without the ${links.length} link(s) this app was opened with: ${messageOf(error)}`);
			}
			if (seams.quit) seams.quit();
			else process.exit(0);
			return true;
		};

		const folders = seams.folders ?? ["/Applications", join(homedir(), "Applications")];
		const installed: Bundle[] = [];
		let free: string | undefined;
		for (const folder of folders) {
			const path = join(folder, `${app.appName}.app`);
			const there = lstatSync(path, { throwIfNoEntry: false });
			if (!there) {
				if (!free && takesNewApps(folder)) free = path;
				continue;
			}
			// A link, another app with this name, or this very one: not a place to go.
			if (!there.isDirectory() || realpathSync(path) === here) continue;
			const bundle = await bundleAt(path, exec);
			if (bundle?.identifier === app.identifier) installed.push(bundle);
		}

		let open: Bundle | undefined;
		for (const other of installed) {
			if (!(await isOpen(other, exec))) continue;
			open = other;
			if (!(await signedLike(here, other.path, exec))) continue;
			console.log(`[shell] ${other.path} (${other.version}) is already open: bringing it forward instead of ${here} (${mine.version})`);
			return await reopen(other.path, false);
		}
		if (open) throw new Error(`${open.path} is already open, and its signature isn't good`);

		let destination: { path: string; replacing?: Bundle; copy: boolean } | undefined;
		for (const other of installed) {
			if (!replaceable(other.path)) continue; // an administrator's, or another account's
			const order = Bun.semver.order(other.version, mine.version);
			const trusted = order >= 0 && (await signedLike(here, other.path, exec));
			if (order > 0 && !trusted) continue; // not to be opened, and not to be downgraded
			const copy = order < 0 || !trusted || (order === 0 && (await opensTranslocated(other.path, exec)));
			destination = { path: other.path, replacing: other, copy };
			break;
		}
		if (!destination && free) destination = { path: free, copy: true };
		if (!destination) throw new Error(`no place for it in ${folders.join(" or ")}`);

		const last = lastDeparture(departure, mine.version);
		const returns = last ? last.returns + (Math.abs(Date.now() - last.at) < RETURN_MS ? 1 : 0) : 0;
		const remember = (at: number) => {
			writeFileSync(departure, JSON.stringify({ version: mine.version, at, returns, ...(last?.opens === false && { opens: false }) } satisfies Departure));
		};
		if (last && returns >= MAX_RETURNS) {
			remember(last.at);
			throw new Error(last.opens === false ? `${destination.path} doesn't open` : `it was opened from ${destination.path} ${MAX_RETURNS} times and came back here`);
		}

		if (destination.copy) await putInPlace(here, destination.path, app.identifier, destination.replacing, exec);
		remember(Date.now()); // if this can't be written, a loop would never stop: the app doesn't leave
		console.log(`[shell] ${destination.copy ? `copied ${here} to ${destination.path}` : `${destination.path} is as recent as ${here}`}: opening it from there`);
		return await reopen(destination.path, true);
	} catch (error) {
		console.error(`[shell] can't update itself from ${target}, and wasn't moved to Applications: ${messageOf(error)}`);
		return false;
	} finally {
		done();
	}
}
