// What an install that nobody watches would cut short. The app says the rest itself, in `onQuitRequested`.
import { jobs } from "../jobs/host.ts";
import { callPlatform } from "../platform/bus.ts";
import type { DownloadState } from "../platform/downloads.ts";
import type { MediaState } from "../platform/index.ts";
import { hasUnsavedChanges, openPages } from "../platform/unsaved.ts";

const TRANSFERS: DownloadState[] = ["requested", "downloading", "pausing", "finishing"];

/** A page that's stuck can leave what it's asked without an answer. */
const ANSWER_MS = 4000;

/** In words, for the error of who asked. Null: nothing. */
export async function interrupts(): Promise<string | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const late = new Promise<string>((resolve) => (timer = setTimeout(() => resolve("a page doesn't answer"), ANSWER_MS)));
	return Promise.race([look(), late]).finally(() => clearTimeout(timer));
}

async function look(): Promise<string | null> {
	if (jobs.list().some(({ state }) => state === "running" || state === "queued")) return "a background job is running";
	const [downloads, windows, pages] = await Promise.all([
		callPlatform<{ state: DownloadState }[]>("webview", "listDownloads").catch(() => []),
		callPlatform<{ modal?: boolean }[]>("window", "list"),
		openPages(),
	]);
	if (downloads.some(({ state }) => TRANSFERS.includes(state))) return "a file is being downloaded";
	if (windows.some(({ modal }) => modal)) return "a dialog is open"; // it doesn't come back
	const media = await Promise.all(pages.map(({ target }) => callPlatform<MediaState>("webview", "getMediaState", { ...target }).catch(() => null)));
	// A call, a film: someone is there without touching anything.
	if (media.some((page) => page?.camera === "active" || page?.microphone === "active")) return "a page uses the camera or the microphone";
	if (media.some((page) => page?.audible)) return "a page is playing sound";
	return (await hasUnsavedChanges()) ? "a page has something that isn't saved" : null;
}
