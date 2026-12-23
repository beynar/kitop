// The app's one install, in its server process: server code and every page share it. The updater
// (index.ts) does the work; this says how far it is, to those who asked and to everyone following.
import { UpdateError } from "./errors.ts";
import type { InstallOptions, UpdateEvent, UpdatePhase, UpdateProgress, UpdateStatus } from "./events.ts";
import type { UpdateInfo, Updater } from "./index.ts";

export interface InstallerDeps {
	updater: Pick<Updater, "check" | "download" | "apply" | "confirm" | "status" | "failure" | "dismissFailure">;
	/** To every page and to server code, on UPDATE_CHANNEL. */
	publish(event: UpdateEvent): void;
	/** Asks the app to quit again, when a quit guard refused the first time. */
	quit(): unknown;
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
	/** The helper is started: what's left is for the app to quit. */
	quitting: boolean;
	done: Promise<void>;
}

const wire = (i: UpdateInfo) => ({
	currentVersion: i.currentVersion,
	version: i.version,
	notes: i.notes ?? null,
	date: i.releasedAt ?? null,
	downloadUrl: i.artifact.url,
	format: i.artifact.format,
	mandatory: i.mandatory,
});

export function createInstaller({ updater, publish, quit, helperGoneMs, everyMs = 100 }: InstallerDeps) {
	let last: UpdateInfo | null = null;
	let run: Run | null = null;
	let toldAt = 0;

	function hear(listener: (progress: UpdateProgress) => void, progress: UpdateProgress) {
		try {
			listener(progress);
		} catch (err) {
			console.error("[shell] update onProgress threw:", err);
		}
	}

	function tell(to: Run, progress: UpdateProgress, always: boolean) {
		to.progress = progress;
		const now = performance.now();
		if (!always && now - toldAt < everyMs) return;
		toldAt = now;
		for (const listener of to.listeners) hear(listener, progress);
		publish({ progress });
	}

	async function go(self: Run) {
		const { signal } = self.stop;
		try {
			const info = last ?? (await updater.check({ signal }));
			if (!info) throw Object.assign(new Error("no update available"), { code: "invalid_args" });
			let part = { patch: false, total: info.artifact.size };
			const at = (phase: UpdatePhase, received: number): UpdateProgress => ({ version: info.version, phase, received, total: part.total, fraction: received / part.total, patch: part.patch });
			const staged = await updater.download(info, {
				signal,
				onStep({ phase, patch, total }) {
					part = { patch, total };
					tell(self, at(phase, phase === "downloading" ? 0 : total), true);
				},
				onProgress: ({ received }) => tell(self, at("downloading", received), received === part.total),
			});
			tell(self, at("installing", part.total), true);
			await updater.apply(staged, { relaunch: true });
		} catch (err: any) {
			const aborted = signal.aborted && self.progress?.phase !== "installing";
			const error = aborted ? new UpdateError("aborted", "the install was canceled", { cause: err }) : err;
			run = null;
			publish({ progress: null, error: { code: error?.code ?? "internal", message: String(error?.message ?? error) } });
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
		run = null;
		publish({ progress: null, failure: await updater.failure().catch(() => null) });
	}

	/** Whether the helper waits for the app no more. By its own word, which dismissing the failure leaves there, and
	 *  only if it can be read: two helpers would be after the same files. */
	const gaveUp = async () => (await updater.status().catch(() => null))?.phase === "failed";

	function stopIfAborted(signal?: AbortSignal) {
		if (signal?.aborted) throw new UpdateError("aborted", "the install was canceled");
	}

	return {
		async check() {
			last = await updater.check();
			return last && wire(last);
		},
		/** One at a time: a second call joins the first. Resolves once the app has been asked to quit. */
		async install({ onProgress, signal }: InstallOptions = {}): Promise<void> {
			stopIfAborted(signal);
			const last = run;
			if (last?.quitting && (await gaveUp())) await over(last); // quitting now would install nothing
			stopIfAborted(signal); // meanwhile
			const joined = run;
			let mine = joined;
			if (!mine) {
				mine = run = { stop: new AbortController(), listeners: new Set(), progress: null, quitting: false, done: Promise.resolve() };
				mine.done = mine.done.then(() => go(mine!));
			}
			const abort = () => mine.stop.abort();
			// Before anything is told: a listener can cancel from its first call.
			signal?.addEventListener("abort", abort, { once: true });
			try {
				if (onProgress) {
					mine.listeners.add(onProgress);
					// Where it is, for the one who joins and no one else: the next event can be a while.
					if (joined?.progress) hear(onProgress, joined.progress);
				}
				if (joined?.quitting) return void (await quit());
				await mine.done;
			} finally {
				signal?.removeEventListener("abort", abort);
			}
		},
		async status(): Promise<UpdateStatus> {
			return { progress: run?.progress ?? null, failure: await updater.failure() };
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
