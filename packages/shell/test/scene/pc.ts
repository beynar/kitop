// An update installed while nobody uses the app (src/updater/scene.ts), on Windows and on X11: this suite is the app
// the user is in, with two windows. Another one says where its windows are, quits, and opens again with that: they're
// back where they were, among the others', and this one keeps the keyboard. macOS: mac.ts.
//   KITOP_DEV=1 bun test/harness.ts test/scene/pc.ts        moves the mouse and changes windows: for CI
import { dlopen, FFIType, ptr } from "bun:ffi";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Harness } from "../harness-worker.ts";

const windows = process.platform === "win32";
const run = (...command: string[]) => Bun.spawnSync(command).stdout.toString().trim();

/** What a person does, and sees, besides what the shell says. A window is a number: its handle, or its X id. */
interface System {
	/** By its title, of this process on X11. */
	find(title: string): number;
	activate(window: number): void;
	active(): number;
	fullscreen(window: number): boolean;
	minimized(window: number): boolean;
	touch(): void;
	/** Opens what `open` opens on another desktop, and comes back to this one. */
	elsewhere(open: () => Promise<void>, window: () => Promise<number>): Promise<void>;
}

const x11 = (): System => ({
	find: (title) => Number(run("xdotool", "search", "--onlyvisible", "--pid", String(process.pid), "--name", title).split("\n")[0]),
	activate: (window) => void run("xdotool", "windowactivate", "--sync", String(window)),
	active: () => Number(run("xdotool", "getactivewindow")),
	fullscreen: (window) => run("xprop", "-id", String(window), "_NET_WM_STATE").includes("FULLSCREEN"),
	minimized: (window) => run("xprop", "-id", String(window), "WM_STATE").includes("Iconic"),
	touch: () => void run("xdotool", "mousemove_relative", "1", "1"),
	async elsewhere(open, window) {
		await open();
		run("xdotool", "set_desktop_for_window", String(await window()), "2");
	},
});

const win32 = (): System => {
	const { i32, u8, u32, u64, ptr: p, void: none } = FFIType;
	const user = dlopen("user32.dll", {
		FindWindowW: { args: [p, p], returns: u64 },
		SetForegroundWindow: { args: [u64], returns: i32 },
		GetForegroundWindow: { args: [], returns: u64 },
		GetWindowRect: { args: [u64, p], returns: i32 },
		GetSystemMetrics: { args: [i32], returns: i32 },
		keybd_event: { args: [u8, u8, u32, u64], returns: none },
		mouse_event: { args: [u32, u32, u32, u32, u64], returns: none },
	}).symbols;
	const wide = (text: string) => ptr(Buffer.from(`${text}\0`, "utf16le"));
	const press = (...keys: number[]) => {
		for (const key of keys) user.keybd_event(key, 0, 0, 0);
		for (const key of keys.reverse()) user.keybd_event(key, 0, 2, 0);
	};
	const [WIN, CTRL, D, LEFT, F24] = [0x5b, 0x11, 0x44, 0x25, 0x87];
	return {
		find: (title) => Number(user.FindWindowW(wide("KitopWindow"), wide(title))),
		activate: (window) => (press(F24), void user.SetForegroundWindow(window)), // Windows wants the last key to be ours
		active: () => Number(user.GetForegroundWindow()),
		fullscreen(window) {
			const r = new Int32Array(4);
			user.GetWindowRect(window, ptr(r));
			return r[0] === 0 && r[1] === 0 && r[2] === user.GetSystemMetrics(0) && r[3] === user.GetSystemMetrics(1);
		},
		minimized: () => false, // its order has none
		touch: () => user.mouse_event(1, 1, 1, 0, 0),
		async elsewhere(open) {
			press(WIN, CTRL, D);
			await Bun.sleep(1500);
			await open();
			press(WIN, CTRL, LEFT);
			await Bun.sleep(1500);
		},
	};
};

export default async (t: Harness) => {
	const system = windows ? win32() : x11();
	const root = mkdtempSync(join(tmpdir(), "kitop-scene-"));
	await t.call("window", "setBounds", { x: 60, y: 200, width: 420, height: 320 });
	await t.call("window", "create", { label: "second", title: "theirs", url: "data:text/html,<title>theirs</title>second", x: 520, y: 200, width: 420, height: 320 });
	await t.sleep(800);
	const second = system.find("theirs"), main = system.find("platform harness");
	const order = async (): Promise<unknown[]> => (await t.call("app", "_scene")).value.order;
	const strangers = await order();
	/** The windows of the other app, front to back. */
	const theirs = async () => (await order()).filter((w) => typeof w === "number" && !strangers.includes(w) && !system.minimized(w)) as number[];

	const scenario = async (name: string, { touched = false, ours = false } = {}) => {
		const label = touched ? `${name}, and the user came to the computer since` : name;
		const dir = join(root, label.replace(/\W+/g, "-"));
		mkdirSync(dir);
		const heard = async (what: string): Promise<any> => {
			for (const end = Date.now() + 20_000; !existsSync(join(dir, what)); await t.sleep(30)) if (Date.now() > end) throw new Error(`no ${what}`);
			return JSON.parse(readFileSync(join(dir, what), "utf8"));
		};
		const tell = (what: string) => writeFileSync(join(dir, what), "");
		const open = (role: string, scene?: unknown) =>
			Bun.spawn([process.execPath, resolve(import.meta.dir, "../harness.ts"), resolve(import.meta.dir, "_window.ts")], {
				env: { ...process.env, SCENE_ROLE: role, SCENE_DIR: dir, SCENE_CASE: name, HARNESS_WINDOW: JSON.stringify({ identifier: "dev.kitop.scene", title: "ours", scene }) },
				stdout: "ignore",
				stderr: "inherit",
			});
		const processes: Bun.Subprocess[] = [];
		try {
			const up = async () => {
				processes.push(open("before"));
				await heard("up");
				await t.sleep(700);
			};
			if (name === "workspace") await system.elsewhere(up, async () => (await theirs())[0]!);
			else await up();
			if (name === "away") run("xdotool", "set_desktop_for_window", run("xdotool", "search", "--name", "^away$"), "2");
			if (name === "order") system.activate(main), await t.sleep(200), system.activate((await theirs())[0]!), await t.sleep(200); // one of ours between the two
			if (!ours) system.activate(second);
			await t.sleep(400);
			tell("leave");
			const { at, ...was } = await heard("before");
			await processes[0]!.exited;
			if (touched) system.activate(second), system.touch();
			await t.sleep(300);
			const seen = new Set<number>();
			const watch = setInterval(() => seen.add(system.active()), windows ? 5 : 60);

			processes.push(open("after", { ...was.scene, at }));
			const now = await heard("after");
			const active = system.active(), there = await theirs();
			clearInterval(watch);
			if (name === "full") {
				t.check("full: not yet, over the one the user is in", !system.fullscreen(there[0]!));
				delete now.scene.windows.main.frame, delete was.scene.windows.main.frame;
			}
			t.check(`${label}: every window is as it was`, Bun.deepEquals(now.scene.windows, was.scene.windows), { was: was.scene.windows, now: now.scene.windows });
			if (ours && !touched) t.check(`${label}: nobody moved, it's in front again`, now.scene.front && (name === "away" ? there.includes(active) : active === there[0]), { active, second, there, order: now.scene.order });
			else {
				t.check(`${label}: the app the user is in keeps the keyboard`, active === second, { active, second });
				// Windows only maximizes a window by making it the active one: the keyboard comes back at once.
				if (!windows || name !== "maximized") t.check(`${label}: all along`, [...seen].every((w) => w === second), { seen: [...seen], second, there });
				const is = now.scene.order.filter((w: unknown) => w !== "small"), were = was.scene.order.filter((w: unknown) => w !== "small");
				// Openbox puts a window behind them all, not under another one: only our own are in order between themselves.
				if (windows && !touched) t.check(`${label}: in the same order, among the others`, name === "full" || Bun.deepEquals(is, were), { were, is });
				else if (!windows && name !== "tray") t.check(`${label}: behind the others, in the same order`, Bun.deepEquals(is.slice(2), were.filter((w: unknown) => typeof w === "string")), { were, is });
				else if (touched) t.check(`${label}: behind the one they came for`, is.indexOf("main") > is.indexOf(second), { is, second });
			}
			if (name === "tray") t.check("tray: its window stays away", !now.windows.main.shows && !there.length, { there, window: now.windows.main });
			if (name === "full") {
				system.activate(there[0]!);
				await t.sleep(1000);
				t.check("full: once the user is in it, it is", system.fullscreen(there[0]!));
			}
			tell("come");
			const back = await heard("come-back");
			if (name === "order") t.check("order: what was minimized still is", back.windows.small.minimized, back.windows.small);
			tell("over");
			await processes[1]!.exited;
		} catch (err) {
			t.check(`${label}: ${(err as Error).message}`, false);
			for (const process of processes) process.kill();
		}
	};
	await scenario("order");
	await scenario("maximized");
	await scenario("full");
	await scenario("workspace");
	await scenario("tray");
	await scenario("front", { ours: true });
	await scenario("front", { ours: true, touched: true });
	if (!windows) await scenario("away", { ours: true }); // one of its windows on another desktop
};
