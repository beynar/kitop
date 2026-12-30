// What an update installed in the background gives back to the launch that follows it: the page the app was on, and
// how its windows were on the screen (native/platform_scene.mm, svc_scene.cc). Written as the app quits, read once.
import { readFileSync, rmSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { callPlatform } from "../platform/bus.ts";
import { pageAt } from "../start-path.ts";
import type { Relaunch } from "./index.ts";
import { SCENE_FILE, writeJson } from "./state.ts";

export interface Scene {
	at: number;
	/** Where the main window was. */
	path?: string;
	/** The app was the one in front. */
	front?: boolean;
	hidden?: boolean;
	/** For the native side. */
	order?: unknown[];
	windows?: Record<string, unknown>;
}

/** The helper waits two minutes at most for the app to quit. Later than that, it's another launch. */
const FRESH_MS = 10 * 60_000;
const file = (dir: string) => join(dir, SCENE_FILE);

/** Nothing here keeps the update from installing: without it, the app comes back as in any launch, behind. */
export async function leaveScene(dir: string, origin: string): Promise<Relaunch> {
	const at = Date.now();
	const [seen, page] = await Promise.all([
		callPlatform<Omit<Scene, "at" | "path">>("app", "_scene").catch(() => null),
		callPlatform<{ url: string | null }>("webview", "getInfo", { windowId: 0 }).catch(() => null),
	]);
	const scene: Scene = { ...seen, at, path: pageAt(page?.url ?? null, origin).path };
	try {
		await mkdir(dir, { recursive: true });
		await writeJson(file(dir), scene);
	} catch (err) {
		console.error("[shell] where the windows were could not be written:", err);
	}
	return { ...(scene.hidden && { hidden: true }), ...(scene.front && { frontSince: at }) };
}

export function takeScene(dir: string): Scene | null {
	let scene: Scene;
	try {
		scene = JSON.parse(readFileSync(file(dir), "utf8"));
	} catch {
		return null; // an ordinary launch
	}
	rmSync(file(dir), { force: true });
	const age = Date.now() - scene?.at;
	return age >= 0 && age < FRESH_MS ? scene : null;
}
