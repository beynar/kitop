// What the app is told about an install, in server code and in pages. Types and names only: page
// code imports it.

/** Where an install is. */
export type UpdatePhase =
	/** The patch or the archive is coming in: `received` moves. */
	| "downloading"
	/** All of it is here: unpacked, its hashes and the system's signature checked. */
	| "verifying"
	/** The helper is started and the app is quitting. Too late to cancel. */
	| "installing";

export interface UpdateProgress {
	/** The version being installed. */
	readonly version: string;
	readonly phase: UpdatePhase;
	/** Bytes received of this download, and its size: the patch's when `patch` is true, else the full archive's. */
	readonly received: number;
	readonly total: number;
	/** received / total, 0 to 1. It stays at 1 after the download. */
	readonly fraction: number;
	/** The download is a delta patch. One that can't be used is replaced by the full archive: downloading starts again from 0, with `patch` false and the archive's `total`. */
	readonly patch: boolean;
}

export interface InstallOptions {
	/** At most ten calls a second while downloading, and one at each change of phase. */
	onProgress?: (progress: UpdateProgress) => void;
	/** Cancels the install, for everyone who asked for it, until its phase is `installing`. */
	signal?: AbortSignal;
}

export type UpdateFailureCode =
	/** The files couldn't be replaced. The previous version is back in place. */
	| "swap_failed"
	/** The app didn't quit in time for the helper to replace it. Nothing was touched. */
	| "quit_timeout"
	/** The helper stopped before it finished: the machine shut down, or something ended it. */
	| "helper_stopped"
	/** The new version didn't start properly twice. The previous one is back, and check() skips that version. */
	| "rolled_back"
	/** The new version didn't start properly twice, and there was no previous copy to put back: it's still what runs. */
	| "rollback_failed";

/** An update that got as far as replacing the app, and isn't what runs now, `rollback_failed` apart. */
export interface UpdateFailure {
	/** The version of that update. */
	readonly version: string;
	readonly code: UpdateFailureCode;
	/** For a log or a support request: in English, it can name files. */
	readonly message: string;
	/** ISO 8601. */
	readonly date: string;
}

export interface UpdateStatus {
	/** The install under way, started in any window or in server code. */
	readonly progress: UpdateProgress | null;
	/** The last update that failed or was rolled back, until dismissFailure() or a newer version runs. With `rollback_failed`, until that version has started well. */
	readonly failure: UpdateFailure | null;
}

/** The broadcast channel an install is followed on, by every page and by server code. */
export const UPDATE_CHANNEL = "desktop:update";

/** What goes on it: only what changed. */
export interface UpdateEvent {
	/** null: the install ended without installing. */
	progress?: UpdateProgress | null;
	/** Why it ended: a stable code (`aborted` when canceled) and a message. */
	error?: { code: string; message: string };
	failure?: UpdateFailure | null;
}
