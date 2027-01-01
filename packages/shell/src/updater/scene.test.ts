import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverPlatformEvent, initPlatformForTests } from "../platform/bus.ts";
import { leaveScene, takeScene, type Scene } from "./scene.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
const folder = () => (dirs.push(mkdtempSync(join(tmpdir(), "kitop-scene-"))), join(dirs.at(-1)!, "updates"));

const origin = "http://127.0.0.1:4000";
/** The native side, with this window on the screen. Null: it doesn't have the call. */
function app(seen: Omit<Scene, "at" | "path"> | null, url: string | null) {
	initPlatformForTests({
		platformCall(request: string) {
			const { id, service, op } = JSON.parse(request);
			// Nothing else: another file's first call may come here.
			const value = { "app._scene": seen, "webview.getInfo": { url } }[`${service}.${op}`];
			queueMicrotask(() => deliverPlatformEvent("platformResult", value ? { id, ok: true, value } : { id, ok: false, error: { code: "unknown", message: "no" } }));
			return JSON.stringify({ pending: true });
		},
	} as any);
}

test("the next launch gets the page and the windows, once", async () => {
	const dir = folder();
	const seen = { front: false, hidden: true, order: [12, "main", 7], windows: { main: { visible: true, frame: "{{1, 2}, {3, 4}}" } } };
	app(seen, `${origin}/notes/3?q=1#end`);
	expect(await leaveScene(dir, origin)).toEqual({ hidden: true });
	const scene = takeScene(dir)!;
	expect(scene).toEqual({ ...seen, at: scene.at, path: "/notes/3?q=1#end" });
	expect([takeScene(dir), existsSync(join(dir, "relaunch.json"))]).toEqual([null, false]);
});

test("the app that was in front says since when, for the helper", async () => {
	const dir = folder();
	app({ front: true, hidden: false, order: ["main"], windows: {} }, `${origin}/`);
	const before = Date.now();
	const how = await leaveScene(dir, origin);
	expect(how).toEqual({ frontSince: takeScene(dir)!.at });
	expect(how.frontSince).toBeGreaterThanOrEqual(before);
});

test("without what the system knows, or on another site's page, the app still comes back", async () => {
	const dir = folder();
	app(null, "https://example.com/sign-in");
	expect(await leaveScene(dir, origin)).toEqual({});
	expect(takeScene(dir)).toEqual({ at: expect.any(Number) });
});

test("one that's old, from the future or cut short is none", async () => {
	const dir = folder();
	app({ order: [] }, null);
	for (const text of [JSON.stringify({ at: Date.now() - 3_600_000 }), JSON.stringify({ at: Date.now() + 60_000 }), "{", "null", "{}"]) {
		await leaveScene(dir, origin);
		writeFileSync(join(dir, "relaunch.json"), text);
		expect([text, takeScene(dir)]).toEqual([text, null]);
	}
});
