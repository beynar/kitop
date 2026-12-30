// An update installed while nobody uses the app: the next launch, opened as the update's helper opens it, on a real
// screen with another app in front. What was where before is where it is after, and the other app keeps the keyboard.
//   bun test/scene/mac.ts [case…]      opens windows, and works Mission Control for `desktop`: for CI
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { shLaunch } from "../../src/updater/helper.ts";

const CASES = ["order", "asleep", "front", "hidden", "tray", "full", "desktop"];
const cases = process.argv.slice(2).length ? process.argv.slice(2) : CASES;
const root = mkdtempSync(join(tmpdir(), "kitop-scene-"));
const shots = process.env.SCENE_SHOTS;
let failed = 0;
const check = (name: string, pass: unknown, detail?: unknown) => {
	if (!pass) failed++;
	console.log(JSON.stringify({ check: name, pass: !!pass, ...(pass || detail === undefined ? {} : { detail }) }));
};
const run = (...command: string[]) => Bun.spawnSync(command).stdout.toString().trim();

/** Launch Services only opens bundles in the background. */
function bundle(name: string): string {
	const app = join(root, `${name}.app`);
	mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
	copyFileSync(process.execPath, join(app, "Contents/MacOS", name));
	chmodSync(join(app, "Contents/MacOS", name), 0o755);
	writeFileSync(join(app, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>${name}</string><key>CFBundleIdentifier</key><string>dev.kitop.scene.${name}</string><key>CFBundleName</key><string>${name}</string><key>CFBundlePackageType</key><string>APPL</string><key>NSHighResolutionCapable</key><true/></dict></plist>`);
	run("codesign", "-f", "-s", "-", app);
	return app;
}
const apps = { other: bundle("KitopSceneOther"), ours: bundle("KitopSceneOurs") };

const command = (app: string, env: Record<string, string>, flags: string[] = []) => ["/usr/bin/open", "-n", ...flags, ...Object.entries({ KITOP_DEV: "1", ...env }).flatMap(([k, v]) => ["--env", `${k}=${v}`]), app, "--args", resolve(import.meta.dir, "../harness.ts"), resolve(import.meta.dir, "_window.ts")];
const inFront = () => run("osascript", "-e", 'tell application "System Events" to get bundle identifier of first process whose frontmost is true');
const pids = (name: string) => run("pgrep", "-x", name).split("\n").filter(Boolean);

for (const scenario of cases) {
	const dir = join(root, scenario);
	mkdirSync(dir);
	const heard = async (what: string, ms = 25_000): Promise<any> => {
		for (const end = Date.now() + ms; !existsSync(join(dir, what)); await Bun.sleep(50)) if (Date.now() > end) throw new Error(`${scenario}: no ${what}`);
		return JSON.parse(readFileSync(join(dir, what), "utf8"));
	};
	const tell = (what: string) => writeFileSync(join(dir, what), "");
	const shot = (name: string) => void (shots && run("screencapture", "-x", join(shots, `${scenario}-${name}.png`)));
	// `asleep` is the first one with the screen off.
	const env = { SCENE_DIR: dir, SCENE_CASE: scenario === "asleep" ? "order" : scenario };
	try {
		if (scenario === "desktop") console.log("a second desktop:", run("osascript", join(import.meta.dir, "desktop.applescript")));
		run(...command(apps.other, { ...env, SCENE_ROLE: "other" }));
		await heard("other");
		run(...command(apps.ours, { ...env, SCENE_ROLE: "before" }));
		await heard("up");
		await Bun.sleep(scenario === "full" ? 2500 : 700);
		// The user goes to the other app, or leaves with ours in front.
		if (scenario !== "front") run("open", apps.other);
		await Bun.sleep(1500);
		shot("1-before");
		tell("leave");
		const { at, ...before } = await heard("before");
		while (pids("KitopSceneOurs").length) await Bun.sleep(20);
		const front = inFront();
		if (scenario === "asleep") run("pmset", "displaysleepnow"), await Bun.sleep(3000);

		const { hidden, front: wasInFront } = before.scene;
		const after = { ...env, SCENE_ROLE: "after", HARNESS_WINDOW: JSON.stringify({ scene: { ...before.scene, at } }) };
		const launch = shLaunch(command(apps.ours, after, ["-g", ...(hidden ? ["-j"] : [])]), wasInFront ? { since: at, argv: command(apps.ours, after) } : undefined);
		run("/bin/sh", "-c", launch);
		const now = await heard("after");
		const frontNow = inFront();
		if (scenario === "asleep") Bun.spawn(["caffeinate", "-u", "-t", "3"]), await Bun.sleep(2000);
		shot("2-after");
		console.log(`${scenario}: its page was there ${now.readyAt} ms after the quit`);

		const rows = (s: any) => Object.fromEntries(Object.entries<any>(s.scene.windows).map(([label, w]) => [label, scenario === "full" ? { ...w, space: undefined } : w]));
		check(`${scenario}: every window is as it was`, Bun.deepEquals(rows(now), rows(before)), { before: rows(before), now: rows(now) });
		// In full screen it was on a screen of its own: it's on the desktop until the app is in use.
		if (scenario !== "full") check(`${scenario}: in the same order, among the other app's`, Bun.deepEquals(now.scene.order, before.scene.order), { before: before.scene.order, now: now.scene.order });
		if (scenario === "front") {
			check("front: nobody touched the Mac: in front again", now.scene.front && frontNow === "dev.kitop.scene.KitopSceneOurs", { frontNow, scene: now.scene });
			continue;
		}
		const lost = scenario === "asleep" ? [] : (await heard("lost")).filter((when: number) => when > at);
		check(`${scenario}: the other app keeps the keyboard, ours never had it`, !lost.length && !now.scene.front && (scenario === "asleep" || frontNow === front), { front, frontNow, lost });
		if (scenario === "tray") check("tray: its window stays away", !now.windows.main.shows && !now.windows.main.visible, now.windows.main);
		if (scenario === "hidden") check("hidden: nothing of it shows", now.scene.hidden && !now.windows.main.visible, { before: before.scene, now });

		// The user comes back to it, as the Dock does.
		tell("come");
		await Bun.sleep(200);
		run("open", apps.ours);
		const back = await heard("come-back");
		shot("3-come-back");
		check(`${scenario}: then it comes to the front, with its window`, back.scene.front && back.windows.main.shows && back.windows.main.visible, back);
		if (scenario === "full") check("full: and is in full screen again", back.windows.main.fullscreen && back.windows.main.bounds.y === 0, back.windows.main);
		if (scenario === "order") check("order: what was minimized still is", back.windows.small.minimized, back.windows.small);
	} catch (err) {
		check(`${scenario}: ${(err as Error).message}`, false);
		shot("failed");
	} finally {
		tell("over");
		for (let i = 0; i < 60 && [...pids("KitopSceneOurs"), ...pids("KitopSceneOther")].length; i++) await Bun.sleep(50);
		for (const pid of [...pids("KitopSceneOurs"), ...pids("KitopSceneOther")]) process.kill(Number(pid), "SIGKILL");
	}
}
console.log(JSON.stringify({ summary: true, failed }));
process.exit(failed ? 1 : 0);
