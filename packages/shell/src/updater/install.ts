// The app's one update under way, in its server process: server code and every page share it. The
// updater (index.ts) does the work; this says how far it is, to those who asked and to everyone following.
import type { QuitReason } from "../platform/app-lifecycle.ts";
import { UpdateError } from "./errors.ts";
import type { InstallOptions, InstallStagedOptions, UpdateEvent, UpdatePhase, UpdateProgress, UpdateStatus } from "./events.ts";
import type { Relaunch, Staged, UpdateInfo, Updater } from "./index.ts";

export interface InstallerDeps {
	updater: Pick<Updater, "check" | "download" | "recall" | "assertReady" | "apply" | "restart" | "confirm" | "status" | "failure" | "dismissFailure">;
	/** To every page and to server code, on UPDATE_CHANNEL. */
	publish(event: UpdateEvent): void;
	/** Asks the app to quit: the guards vote, then quitting() or stays(). `update`: nobody may be there to answer one. */
	quit(reason: "api" | "update"): unknown;
	/** What an install that nobody watches would interrupt. Null: nothing. */
	interrupts?(): Promise<string | null>;
	/** The app is about to quit and come back in the background: what the next launch needs to put it back is written. */
	leave?(): Promise<Relaunch>;
	/** A version that's ready is installed when the user quits. */
	installOnQuit?: boolean;
	/** When the helper has surely stopped waiting for the app to quit. */
	helperGoneMs: number;
	/** Between two progress events of a download. */
	everyMs?: number;
}

export type Installer = ReturnType<typeof createInstaller>;

interface Run {
	stop: AbortController;
	listeners: Set<(progress: UpdateProgress) => void>;
	progress: UpdateProgress | null;
	/** Someone asked for more than the download. */
	installs: boolean;
	/** The helper is started: what's left is for the app to quit. */
	quitting: boolean;
	done: Promise<void>;
}

/** A quit asked for by install(): the helper starts once every guard has said yes. */
interface Leaving extends PromiseWithResolvers<void> {
	background: boolean;
}

/** The user quits. Not the session ending: the helper would be stopped halfway, or hold the machine. */
const BY_THE_USER: QuitReason[] = process.platform === "win32" ? ["api", "menu", "lastWindowClosed"] : ["api", "menu", "lastWindowClosed", "system"]; // on Windows, that one is an installer's

const wire = (i: UpdateInfo) => ({
	currentVersion: i.currentVersion,
	version: i.version,
	notes: i.notes ?? null,
	date: i.releasedAt ?? null,
	downloadUrl: i.artifact.url,
	format: i.artifact.format,
	mandatory: i.mandatory,
});

const canceled = (cause?: unknown) => new UpdateError("aborted", "the install was canceled", { cause });
const busy = (why: string) => new UpdateError("busy", `the update waits: ${why}`);

export function createInstaller({ updater, publish, quit, interrupts, leave, installOnQuit, helperGoneMs, everyMs = 100 }: InstallerDeps) {
	let last: UpdateInfo | null = null;
	let run: Run | null = null;
	/** Downloaded and checked by this run of the app. */
	let ready: Staged | null = null;
	let recalling: Promise<void> | null = null;
	let leaving: Leaving | null = null;
	/** The helper that waits for the app to quit, or is being started. One at a time, whoever asks: two would be after
	 *  the same files. Null again when it couldn't start, or has given up. */
	let helper: Promise<unknown> | null = null;
	/** The app has been asked to quit for downloadAndInstall(), and no guard has said no since: it comes back, even once
	 *  that helper has given up. The user can take longer to answer than it waits. */
	let returns = false;
	let toldAt = 0;

	/** For the helper that waits already. */
	function quitAgain() {
		returns = true;
		return quit("api");
	}

	function start(work: () => Promise<unknown>): Promise<unknown> {
		const mine = (helper = work());
		mine.catch(() => {
			if (helper === mine) helper = null;
		});
		return mine;
	}

	function hear(listener: (progress: UpdateProgress) => void, progress: UpdateProgress) {
		try {
			listener(progress);
		} catch (err) {
			console.error("[shell] update onProgress threw:", err);
		}
	}

	function tell(to: Run, { quiet: _, ...now }: UpdateProgress, always: boolean, staged?: string) {
		const progress: UpdateProgress = to.installs ? now : { ...now, quiet: true };
		to.progress = progress;
		const at = performance.now();
		if (!always && at - toldAt < everyMs) return;
		toldAt = at;
		for (const listener of to.listeners) hear(listener, progress);
		publish({ progress, ...(staged && { staged }) });
	}

	const installing = ({ info, delta }: Staged): UpdateProgress => {
		const total = (delta && info.patch?.size) || info.artifact.size;
		return { version: info.version, phase: "installing", received: total, total, fraction: 1, patch: !!delta };
	};

	async function go(self: Run) {
		const { signal } = self.stop;
		try {
			await recalling;
			const info = last ?? ready?.info ?? (await updater.check({ signal }));
			if (!info) throw Object.assign(new Error("no update available"), { code: "invalid_args" });
			// There already, unless its files are gone since.
			if (ready?.info.version !== info.version || !(await updater.assertReady(ready).then(() => true, () => false))) {
				let part = { patch: false, total: info.artifact.size };
				const at = (phase: UpdatePhase, received: number): UpdateProgress => ({ version: info.version, phase, received, total: part.total, fraction: received / part.total, patch: part.patch });
				ready = await updater.download(info, {
					signal,
					onStep({ phase, patch, total }) {
						part = { patch, total };
						tell(self, at(phase, phase === "downloading" ? 0 : total), true);
					},
					onProgress: ({ received }) => tell(self, at("downloading", received), received === part.total),
				});
				if (signal.aborted) throw canceled();
				if (!self.installs) publish({ progress: null, staged: info.version });
			}
			if (!self.installs) return void (run = null);
			// An install() the guards are voting on, or a quit that installs it already.
			while (leaving || helper) {
				if (leaving) await leaving.promise.catch(() => {});
				else if (await waited()) return void (run = null);
			}
			if (signal.aborted) throw canceled();
			tell(self, installing(ready), true, info.version);
			returns = true;
			await start(() => updater.apply(ready!, { relaunch: true }));
		} catch (err: any) {
			returns = false;
			const error = signal.aborted && self.progress?.phase !== "installing" ? canceled(err) : err;
			run = null;
			publish({ progress: null, error: { code: error?.code ?? "internal", message: String(error?.message ?? error) }, ...(!self.installs && { quiet: true as const }) });
			throw error;
		}
		// The app is on its way out, unless a quit guard said no. It can still quit in time; past that,
		// the helper has given up and the update has failed, with the app still running.
		self.quitting = true;
		setTimeout(() => over(self), helperGoneMs).unref?.();
	}

	/** The app didn't quit in time. */
	async function over(self: Run) {
		if (run !== self) return;
		run = helper = null;
		publish({ progress: null, failure: await updater.failure().catch(() => null) });
	}

	/** Whether the helper waits for the app no more. By its own word, which dismissing the failure leaves there, and
	 *  only if it can be read: two helpers would be after the same files. */
	const gaveUp = async () => (await updater.status().catch(() => null))?.phase === "failed";
	/** A helper started before the guards had answered may still be waiting: quitting is enough then. */
	async function waited(): Promise<boolean> {
		if (!helper || !(await helper.then(() => true, () => false))) return false;
		const last = run;
		if (last?.quitting && (await gaveUp())) await over(last); // quitting now would install nothing
		return !!helper;
	}

	function stopIfAborted(signal?: AbortSignal) {
		if (signal?.aborted) throw canceled();
	}

	/** One at a time: a second call joins the first. */
	async function ask(installs: boolean, { onProgress, signal }: InstallOptions): Promise<void> {
		stopIfAborted(signal);
		if (run?.quitting) await waited();
		stopIfAborted(signal); // meanwhile
		const joined = run;
		if (joined?.quitting && !installs) return; // it's more than ready
		let mine = joined;
		if (!mine) {
			mine = run = { stop: new AbortController(), listeners: new Set(), progress: null, installs, quitting: false, done: Promise.resolve() };
			mine.done = mine.done.then(() => go(mine!));
		}
		const noticed = installs && !mine.installs;
		mine.installs ||= installs;
		const abort = () => mine.stop.abort();
		// Before anything is told: a listener can cancel from its first call.
		signal?.addEventListener("abort", abort, { once: true });
		try {
			if (onProgress) {
				mine.listeners.add(onProgress);
				// Where it is, for the one who joins and no one else: the next event can be a while.
				if (joined?.progress && !noticed) hear(onProgress, joined.progress);
			}
			// Someone waits for it now: every window can show it.
			if (noticed && joined?.progress) tell(mine, joined.progress, true);
			if (joined?.quitting) return void (await quitAgain());
			await mine.done;
		} finally {
			signal?.removeEventListener("abort", abort);
		}
	}

	return {
		async check() {
			last = await updater.check();
			return last && wire(last);
		},
		/** Resolves once the app has been asked to quit. */
		downloadAndInstall: (options: InstallOptions = {}) => ask(true, options),
		/** Resolves once it's ready to install. The app goes on. */
		async download(options: InstallOptions = {}): Promise<void> {
			const wanted = last;
			await ask(false, options);
			// It joined the download of an older one.
			if (wanted && ready && Bun.semver.order(ready.info.version, wanted.version) < 0) await ask(false, options);
		},
		/** The version that's ready: resolves once every guard has said yes and the app is on its way out. */
		async install({ relaunch }: InstallStagedOptions = {}): Promise<void> {
			const background = relaunch === "background";
			if (await waited()) {
				// The guards have said no to that one, and it brings the app back in front: not while nobody looks.
				if (background) throw busy("another install waits for the app to quit");
				return void (await quitAgain());
			}
			await recalling;
			if (!ready) throw new UpdateError("not_staged", "no update is ready to install: download() one first");
			if (leaving) {
				leaving.background &&= background; // someone wants it now: the app comes back in front of them
				return leaving.promise;
			}
			const mine: Leaving = (leaving = { ...Promise.withResolvers<void>(), background });
			mine.promise.catch(() => {}); // for those who join; this call throws it
			try {
				if (background) {
					const reason = run ? "another download is under way" : await interrupts?.();
					if (reason) throw busy(reason);
				}
				await updater.assertReady(ready); // the app wouldn't come back from a quit with nothing to install
				await quit(background ? "update" : "api");
			} catch (err) {
				if (leaving === mine) leaving = null;
				mine.reject(err);
			}
			return mine.promise;
		},
		/** Every guard has said yes, the app is still whole. What an install needs from it is done here. */
		async quitting(reason: QuitReason): Promise<void> {
			const mine = leaving;
			leaving = null;
			// downloadAndInstall()'s waits for the app already, or is starting.
			while (helper) if (await waited()) return mine?.resolve();
			// The user's own quit came first: the app doesn't come back from it.
			const back = mine ? !mine.background || reason === "update" : returns && reason === "api";
			if (!ready || !(back || (installOnQuit && BY_THE_USER.includes(reason)))) return mine?.reject(busy("the app is quitting"));
			const staged = ready;
			let how: Relaunch | undefined;
			try {
				await start(async () => {
					if (mine?.background && back) how = (await leave?.()) ?? {};
					if (back) publish({ progress: { ...installing(staged), ...(how && { quiet: true as const }) } });
					await updater.apply(staged, { relaunch: how ?? back, quit: false });
				});
				mine?.resolve();
			} catch (err) {
				console.error("[shell] the update could not be installed:", err);
				mine?.reject(err);
				if (back) await updater.restart({ quit: false, relaunch: how });
			}
		},
		/** A guard said no. */
		stays(): void {
			leaving?.reject(busy("the app was kept open"));
			leaving = null;
			returns = false;
		},
		/** What an earlier run left ready, once this version has been confirmed. */
		recall: () =>
			(recalling ??= (async () => {
				if (run || ready) return;
				ready = await updater.recall().catch(() => null);
				if (ready) publish({ staged: ready.info.version });
			})().finally(() => (recalling = null))),
		async status(): Promise<UpdateStatus> {
			return { progress: run?.progress ?? null, staged: ready?.info.version ?? null, failure: await updater.failure() };
		},
		/** This version runs well: what it settles is said to those who show a failure. */
		async confirm(): Promise<void> {
			const before = await updater.failure().catch(() => null);
			await updater.confirm();
			const after = await updater.failure().catch(() => null);
			if (before && !after) publish({ failure: null });
		},
		async dismissFailure(): Promise<void> {
			await updater.dismissFailure();
			publish({ failure: null });
		},
	};
}
