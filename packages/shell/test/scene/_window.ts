// An app of mac.ts, and of pc.ts: in the platform harness. SCENE_ROLE says which.
//   other   the app the user is in, two windows side by side
//   before  ours, which writes down where it is when it's told to, and quits
//   after   ours again, opened the way the helper of an update does, with what the first one wrote
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Harness } from "../harness-worker.ts";
import { moveToOtherDesktop } from "./desktops.ts";

const { SCENE_ROLE: role, SCENE_DIR: dir = "", SCENE_CASE: scenario } = process.env;
const say = (name: string, value: unknown) => {
	writeFileSync(join(dir, `${name}.tmp`), JSON.stringify(value));
	renameSync(join(dir, `${name}.tmp`), join(dir, name));
};

export default async (t: Harness) => {
	const op = async (service: string, name: string, args: Record<string, unknown> = {}) => {
		const r = await t.call(service, name, args);
		if (!r.ok) throw new Error(`${service}.${name}: ${r.error?.message}`);
		return r.value;
	};
	const told = async (what: string) => {
		while (!existsSync(join(dir, what))) await t.sleep(50);
	};
	const page = "data:text/html,<body style='background:";
	const look = async () => {
		const windows = Object.fromEntries((await op("window", "list")).map((w: any) => [w.label, w]));
		for (const w of Object.values<any>(windows)) {
			w.minimized = (await op("window", "isMinimized", { windowId: w.windowId })).minimized;
			w.fullscreen = await op("window", "isFullscreen", { windowId: w.windowId });
			w.shows = await op("window", "isVisible", { windowId: w.windowId });
		}
		return { scene: await op("app", "_scene"), windows };
	};
	if (role === "other") {
		await op("window", "setBounds", { x: 60, y: 200, width: 420, height: 320 });
		// When it lost the keyboard, for as long as it's there.
		const lost: number[] = [];
		t.onEvent((name) => name === "appDeactivated" && (lost.push(Date.now()), say("lost", lost)));
		say("lost", lost);
		await op("window", "create", { label: "second", url: `${page}%23ccf'>`, x: 520, y: 200, width: 420, height: 320 });
		await t.sleep(500);
		say("other", await op("app", "_scene"));
		return told("over");
	}
	if (role === "before") {
		await op("window", "setBounds", { x: 200, y: 300, width: 400, height: 340 });
		if (scenario === "order") {
			await op("window", "create", { label: "right", url: `${page}%23fcc'>`, x: 640, y: 320, width: 300, height: 300 });
			await op("window", "create", { label: "covered", url: `${page}%23fcc'>`, x: 100, y: 260, width: 200, height: 160 });
			await op("window", "create", { label: "small", url: `${page}%23fcc'>`, x: 300, y: 400, width: 300, height: 200 });
			await t.sleep(1000);
			await op("window", "minimize", { windowId: (await look()).windows.small.windowId });
		}
		if (scenario === "away") await op("window", "create", { label: "away", title: "away", url: "data:text/html,<title>away</title>away", x: 640, y: 320, width: 300, height: 300, focus: false });
		if (scenario === "tray") await op("window", "hide", { windowId: 0 });
		if (scenario === "maximized") await op("window", "maximize", { windowId: 0 });
		if (scenario === "full") await op("window", "setFullscreen", { windowId: 0, fullscreen: true });
		if (scenario === "desktop") say("desktop", await moveToOtherDesktop());
		if (scenario === "hidden") await op("app", "hide");
		say("up", true);
		await told("leave");
		say("before", { at: Date.now(), ...(await look()) });
		return;
	}
	const scene = JSON.parse(process.env.HARNESS_WINDOW!).scene;
	const readyAt = Date.now() - scene.at;
	for (const label of Object.keys(scene.windows).filter((l) => l !== "main")) {
		// As restore-windows.ts opens them, the one with the keyboard last.
		await op("window", "create", { label, url: `${page}%23cfc'>`, x: 0, y: 0, width: 250, height: 200, restore: true, focus: label === "covered" });
	}
	if (scenario === "full") await op("window", "setFullscreen", { windowId: 0, fullscreen: true }); // as host.windowState.restore() asks
	await op("window", "focus", { windowId: 0 }); // the app's own, at each launch
	await t.sleep(2500);
	say("after", { readyAt, ...(await look()) });
	await told("come");
	await t.sleep(4000);
	say("come-back", await look());
	await told("over");
};
