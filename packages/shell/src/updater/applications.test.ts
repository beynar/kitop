// On real bundles, in a temporary folder: never the real Applications, and `open` is a script that
// writes down what it was asked. Nothing here opens an app or a window.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { moveToApplications, type MoveSeams } from "./applications.ts";
import { runTool, type Run } from "./signature.ts";
import { assertDisposable, waitFor } from "./test-utils.ts";

const ID = "dev.kitop.move-test";
// What a shell or a pattern would trip on.
const NAME = `Arnaud's "Notes" $(touch pwned) [b+] é`;
const EXE = "MoveTest";

const run = (...argv: string[]) => {
	const { exitCode, stdout, stderr } = Bun.spawnSync(argv);
	if (exitCode !== 0) throw new Error(`${argv.join(" ")}: ${stderr}`);
	return stdout.toString();
};
const quarantine = (path: string, flags = "0081") => run("/usr/bin/xattr", "-wr", "com.apple.quarantine", `${flags};00000000;Safari;11111111-1111-1111-1111-111111111111`, path);
const quarantined = (path: string) => run("/usr/bin/xattr", "-lrs", path).includes("com.apple.quarantine");
const verifies = (path: string) => Bun.spawnSync(["/usr/bin/codesign", "--verify", "--deep", "--strict", path]).exitCode === 0;

// examples/notes/tests/applications-real.test.ts deletes the app from the real Applications.
test("the test on the real Applications refuses a machine that's used, and an app or data already there", () => {
	const folder = mkdtempSync(join(tmpdir(), "kitop-disposable-"));
	try {
		const [app, data] = [join(folder, "App.app"), join(folder, "data")];
		expect(() => assertDisposable([app, data], {})).toThrow("only runs on a CI machine");
		expect(() => assertDisposable([app, data], { GITHUB_ACTIONS: "true" })).not.toThrow();
		symlinkSync(join(folder, "nowhere"), app);
		mkdirSync(data);
		expect(() => assertDisposable([app, data], { GITHUB_ACTIONS: "true" })).toThrow(`not this test's to delete: ${app}, ${data}`);
		expect(readdirSync(folder)).toHaveLength(2);
	} finally {
		rmSync(folder, { recursive: true });
	}
});

describe.if(process.platform === "darwin")("moveToApplications", () => {
	let root: string;
	let system: string;
	let user: string;
	let disk: string;
	let data: string;
	let opened: string;
	let asked = 0;
	let quits: number;
	let logs: string[];
	const console_ = { log: console.log, error: console.error };
	const children: Bun.Subprocess[] = [];

	/** An ad-hoc signed app. `from`: its executable, `true` by default. */
	function makeApp(folder: string, version: string, options: { id?: string; name?: string; from?: string; extra?: (app: string) => void } = {}) {
		const app = join(folder, `${options.name ?? NAME}.app`);
		mkdirSync(join(app, "Contents/MacOS"), { recursive: true });
		mkdirSync(join(app, "Contents/Resources"));
		copyFileSync(options.from ?? "/usr/bin/true", join(app, "Contents/MacOS", EXE), constants.COPYFILE_FICLONE);
		chmodSync(join(app, "Contents/MacOS", EXE), 0o755);
		writeFileSync(join(app, "Contents/Resources/version.txt"), version);
		writeFileSync(
			join(app, "Contents/Info.plist"),
			`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${options.id ?? ID}</string><key>CFBundleShortVersionString</key><string>${version}</string><key>CFBundleExecutable</key><string>${EXE}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>\n`,
		);
		options.extra?.(app);
		run("/usr/bin/codesign", "--force", "--sign", "-", app);
		return app;
	}
	/** The app as it stands on a disk nobody can write to. */
	const onDisk = (version: string, options?: Parameters<typeof makeApp>[2]) => {
		const app = makeApp(disk, version, options);
		chmodSync(disk, 0o555);
		return app;
	};
	const version = (app: string) => readFileSync(join(app, "Contents/Resources/version.txt"), "utf8");
	const inSystem = () => join(system, `${NAME}.app`);
	const inUser = () => join(user, `${NAME}.app`);

	const launch = (app: string, seams: MoveSeams = {}, args: string[] = [], opened?: string[]) =>
		moveToApplications(
			{ appName: NAME, identifier: ID, version: version(app), update: { manifestUrl: "https://example.com/update.json", publicKey: "AAAA", moveToApplications: true }, args, opened: opened && (() => (asked++, opened)) },
			// A pid that isn't there: this process has already left, as far as the one it leaves behind can tell.
			{ execPath: join(app, "Contents/MacOS", EXE), folders: [system, user], dataDir: data, open: join(root, "open"), quit: () => void quits++, waitForPid: 99_999_999, ...seams },
		);
	/** The arguments `open` was given, one launch after the other. */
	const openings = () => (existsSync(opened) ? readFileSync(opened, "utf8").split("end of call").slice(0, -1).map((call) => call.split("\0").slice(0, -1)) : []);
	const openedWith = async (...args: string[]) => {
		await waitFor(() => openings().length);
		expect(openings()).toEqual([args]);
		rmSync(opened);
	};
	const stays = async (move: Promise<boolean>, why: RegExp) => {
		expect(await move).toBe(false);
		expect(logs.join("\n")).toMatch(why);
		expect(quits).toBe(0);
		await Bun.sleep(150); // what it would have left behind
		expect(openings()).toEqual([]);
	};
	/** `act`, once the copy is made and the app there was looked at for the last time: before the swap, nothing else is asked. */
	const onceDecided = (act: () => unknown): Run => {
		let copied = false;
		return async (argv) => {
			const result = await runTool(argv);
			if (argv[0] === "/usr/bin/ditto") copied = true;
			else if (copied && argv[0] === "/usr/bin/plutil" && argv.at(-1)!.startsWith(inSystem())) {
				copied = false;
				await act();
			}
			return result;
		};
	};
	/** Only the apps: no copy left half way. */
	const nothingElse = () => {
		for (const folder of [system, user]) if (existsSync(folder)) expect(readdirSync(folder).filter((name) => !name.endsWith(".app"))).toEqual([]);
	};

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "kitop-move-")));
		system = join(root, "Applications");
		user = join(root, "home/Applications");
		disk = join(root, "disk");
		data = join(root, "home/Library/Application Support", ID);
		opened = join(root, "opened");
		quits = 0;
		logs = [];
		for (const folder of [system, join(root, "home"), disk]) mkdirSync(folder);
		writeFileSync(join(root, "open"), `#!/bin/sh\n{ for arg in "$@"; do printf '%s\\0' "$arg"; done; printf 'end of call'; } >>'${opened}'\n`);
		chmodSync(join(root, "open"), 0o755);
		console.log = console.error = (...args: unknown[]) => void logs.push(args.join(" "));
	});
	afterEach(async () => {
		Object.assign(console, console_);
		for (const child of children.splice(0)) {
			child.kill("SIGKILL");
			await child.exited;
		}
		run("/bin/chmod", "-R", "u+rwX", root);
		rmSync(root, { recursive: true, force: true });
	});

	test("an app that can be replaced where it stands stays there", async () => {
		const app = makeApp(disk, "1.0.0");
		expect(await launch(app)).toBe(false);
		expect([quits, logs, readdirSync(system), existsSync(user), existsSync(data)]).toEqual([0, [], [], false, false]);
	});

	test("not in a bundle, or not on macOS: nothing", async () => {
		const app = onDisk("1.0.0");
		expect(await launch(app, { platform: "linux" })).toBe(false);
		expect(await launch(app, { platform: "win32" })).toBe(false);
		expect(await launch(app, { execPath: join(disk, "bare") })).toBe(false);
		expect([quits, logs, readdirSync(system)]).toEqual([0, [], []]);
	});

	test("copied whole, out of quarantine and verified, then opened with this launch's arguments", async () => {
		const app = makeApp(disk, "1.0.0", {
			extra: (app) => {
				writeFileSync(join(app, "Contents/Resources/read-only"), "");
				symlinkSync("version.txt", join(app, "Contents/Resources/link"));
			},
		});
		quarantine(app);
		chmodSync(join(app, "Contents/Resources/read-only"), 0o444);
		chmodSync(disk, 0o555);
		const args = ["--flag", "it's $HOME", "`x`; y", ""];
		expect(await launch(app, {}, args)).toBe(true);
		expect(quits).toBe(1);
		await openedWith("-n", inSystem(), "--args", ...args);
		expect(version(inSystem())).toBe("1.0.0");
		expect(quarantined(inSystem())).toBe(false);
		expect(verifies(inSystem())).toBe(true);
		expect(lstatSync(join(inSystem(), "Contents/Resources/link")).isSymbolicLink()).toBe(true);
		expect(existsSync(user)).toBe(false);
		expect(existsSync(join(root, "pwned"))).toBe(false);
		nothingElse();

		// And from there, it stays, with nothing left to remember.
		expect(existsSync(join(data, ".move-to-applications"))).toBe(true);
		expect(await launch(inSystem())).toBe(false);
		expect(readdirSync(data)).toEqual([]);
	});

	test("the links and documents it was opened with go to the one that opens, new or already there", async () => {
		const app = onDisk("1.0.0"), links = ["my-app://note/1?a=b c&d='e'#f", "file:///Users/me/a%20note.md"];
		const leaving = Bun.spawn(["/bin/sleep", "30"]);
		children.push(leaving);
		expect(await launch(app, { waitForPid: leaving.pid }, ["--flag"], links)).toBe(true);
		leaving.kill();
		await leaving.exited;
		await openedWith("-n", "-a", inSystem(), ...links, "--args", "--flag");
		await Bun.sleep(300);
		expect(openings()).toEqual([]); // once, not without them too
		expect(await launch(app, {}, ["--flag"], [])).toBe(true);
		await openedWith("-n", inSystem(), "--args", "--flag");
		// Not asked for when it stays: they're for this one, then.
		expect(await launch(inSystem(), {}, [], links)).toBe(false);
		expect(asked).toBe(2);
	});

	test("it opens again only once this process has left", async () => {
		const leaving = Bun.spawn(["/bin/sleep", "30"]);
		children.push(leaving);
		expect(await launch(onDisk("1.0.0"), { waitForPid: leaving.pid })).toBe(true);
		await Bun.sleep(400);
		expect(openings()).toEqual([]);
		leaving.kill();
		await leaving.exited;
		await openedWith("-n", inSystem());
	});

	test("/Applications can't be written to: the user's own, made if it isn't there", async () => {
		chmodSync(system, 0o555);
		expect(await launch(onDisk("1.0.0"))).toBe(true);
		await openedWith("-n", inUser());
		expect(verifies(inUser())).toBe(true);
	});

	test("no folder takes it: it runs where it is", async () => {
		chmodSync(system, 0o555);
		chmodSync(join(root, "home"), 0o555);
		await stays(launch(onDisk("1.0.0"), { dataDir: join(root, "data") }), /no place for it/);
	});

	describe("an app already there", () => {
		test("older: replaced, and nothing left of it", async () => {
			makeApp(system, "1.0.0", { extra: (app) => writeFileSync(join(app, "Contents/Resources/old"), "") });
			expect(await launch(onDisk("1.1.0"))).toBe(true);
			await openedWith("-n", inSystem());
			expect(version(inSystem())).toBe("1.1.0");
			expect(existsSync(join(inSystem(), "Contents/Resources/old"))).toBe(false);
			nothingElse();
		});

		test("as recent or newer: opened as it is", async () => {
			const app = onDisk("1.1.0");
			for (const there of ["1.1.0", "1.2.0"]) {
				rmSync(inSystem(), { recursive: true, force: true });
				makeApp(system, there);
				const { ino } = lstatSync(inSystem());
				expect(await launch(app)).toBe(true);
				await openedWith("-n", inSystem());
				expect([version(inSystem()), lstatSync(inSystem()).ino]).toEqual([there, ino]);
				rmSync(data, { recursive: true });
			}
		});

		test("the same version, but macOS would run it translocated: replaced by one it won't", async () => {
			quarantine(makeApp(system, "1.0.0"));
			expect(await launch(onDisk("1.0.0"))).toBe(true);
			await openedWith("-n", inSystem());
			expect(quarantined(inSystem())).toBe(false);
		});

		test("the same version, dragged there in the Finder: opened as it is", async () => {
			quarantine(makeApp(system, "1.0.0"), "01c1");
			const { ino } = lstatSync(inSystem());
			expect(await launch(onDisk("1.0.0"))).toBe(true);
			await openedWith("-n", inSystem());
			expect(lstatSync(inSystem()).ino).toBe(ino);
		});

		test("damaged: the same version is replaced, a newer one is neither opened nor downgraded", async () => {
			const app = onDisk("1.0.0");
			writeFileSync(join(makeApp(system, "1.0.0"), "Contents/Resources/added"), "");
			expect(await launch(app)).toBe(true);
			await openedWith("-n", inSystem());
			expect(verifies(inSystem())).toBe(true);

			rmSync(inSystem(), { recursive: true });
			rmSync(data, { recursive: true });
			writeFileSync(join(makeApp(system, "1.1.0"), "Contents/Resources/added"), "");
			expect(await launch(app)).toBe(true);
			await openedWith("-n", inUser());
			expect(version(inSystem())).toBe("1.1.0");
		});

		test("another app with this name, or a file: never touched", async () => {
			const app = onDisk("2.0.0");
			makeApp(system, "1.0.0", { id: "com.example.other" });
			expect(await launch(app)).toBe(true);
			await openedWith("-n", inUser());
			expect(version(inSystem())).toBe("1.0.0");

			rmSync(inSystem(), { recursive: true });
			rmSync(inUser(), { recursive: true });
			writeFileSync(inSystem(), "mine");
			expect(await launch(app)).toBe(true);
			await openedWith("-n", inUser());
			expect(readFileSync(inSystem(), "utf8")).toBe("mine");
		});

		test("a link planted there is not followed, whatever it leads to", async () => {
			const app = onDisk("2.0.0");
			const elsewhere = join(root, "elsewhere");
			mkdirSync(elsewhere);
			const older = makeApp(elsewhere, "1.0.0");
			for (const target of [older, elsewhere, join(root, "nowhere")]) {
				rmSync(inSystem(), { force: true });
				rmSync(inUser(), { recursive: true, force: true });
				rmSync(data, { recursive: true, force: true });
				symlinkSync(target, inSystem());
				expect(await launch(app)).toBe(true);
				await openedWith("-n", inUser());
				expect(lstatSync(inSystem()).isSymbolicLink()).toBe(true);
			}
			expect(readdirSync(elsewhere)).toEqual([basename(older)]);
			expect(version(older)).toBe("1.0.0");
		});

		test("not ours to write: the next folder", async () => {
			chmodSync(makeApp(system, "1.0.0"), 0o555);
			expect(await launch(onDisk("1.1.0"))).toBe(true);
			await openedWith("-n", inUser());
			expect(version(inSystem())).toBe("1.0.0");
		});

		test("it's this very one, which this user can't change: a copy of their own", async () => {
			chmodSync(makeApp(system, "1.0.0"), 0o555);
			expect(await launch(inSystem())).toBe(true);
			await openedWith("-n", inUser());
		});

		test("in ~/Applications: updated there, not doubled in /Applications", async () => {
			makeApp(user, "1.0.0");
			expect(await launch(onDisk("1.1.0"))).toBe(true);
			await openedWith("-n", inUser());
			expect(version(inUser())).toBe("1.1.0");
			expect(readdirSync(system)).toEqual([]);
		});
	});

	describe("the other copy is open", () => {
		/** Its executable is Bun's, so it can be kept running without a window. */
		async function running(app: string, ...args: string[]) {
			const child = Bun.spawn(["./" + EXE, "-e", "console.log('up'); setInterval(() => {}, 1000)", ...args], { cwd: join(app, "Contents/MacOS"), stdout: "pipe", stderr: "ignore" });
			children.push(child);
			await child.stdout.getReader().read();
			return child;
		}

		for (const there of ["1.0.0", "1.1.0", "1.2.0"])
			test(`${there}: brought forward by 1.1.0, not replaced, not started twice`, async () => {
				await running(makeApp(user, there, { from: process.execPath }));
				expect(await launch(onDisk("1.1.0"), {}, ["--flag"])).toBe(true);
				expect(quits).toBe(1);
				await openedWith(inUser());
				expect(version(inUser())).toBe(there);
				expect(readdirSync(system)).toEqual([]);
				// As often as it's asked: nothing is looping.
				for (let i = 0; i < 3; i++) {
					expect(await launch(join(disk, `${NAME}.app`))).toBe(true);
					await openedWith(inUser());
				}
			}, 60_000);

		test("under a name on disk with its é taken apart: the same app", async () => {
			await running(makeApp(system, "1.0.0", { from: process.execPath, name: NAME.normalize("NFD") }));
			expect(await launch(onDisk("1.0.0"))).toBe(true);
			await openedWith(inSystem());
		}, 60_000);

		test("an agent's `--mcp` server isn't the app being open", async () => {
			await running(makeApp(system, "1.0.0", { from: process.execPath }), "--mcp");
			expect(await launch(onDisk("1.1.0"))).toBe(true);
			await openedWith("-n", inSystem());
			expect(version(inSystem())).toBe("1.1.0");
		}, 60_000);

		test("opened during the copy: it isn't pulled from under it", async () => {
			const older = makeApp(system, "1.0.0", { from: process.execPath });
			const exec: Run = async (argv) => {
				if (argv[0] === "/usr/bin/ditto") await running(older);
				return runTool(argv);
			};
			await stays(launch(onDisk("1.1.0"), { exec }), /was opened meanwhile/);
			expect(version(inSystem())).toBe("1.0.0");
			nothingElse();
		}, 60_000);

		test("opened just before they trade places: it gets its place back", async () => {
			const older = makeApp(system, "1.0.0", { from: process.execPath });
			const exec = onceDecided(() => running(older));
			await stays(launch(onDisk("1.1.0"), { exec }), /was opened meanwhile/);
			expect(version(inSystem())).toBe("1.0.0");
			nothingElse();
		}, 60_000);

		test("it isn't signed like this one: it isn't opened, and neither is a second one", async () => {
			const other = makeApp(user, "1.2.0", { from: process.execPath });
			await running(other);
			writeFileSync(join(other, "Contents/Resources/added"), "");
			await stays(launch(onDisk("1.1.0")), /already open, and its signature isn't good/);
			expect(readdirSync(system)).toEqual([]);

			// Unless a good one is open too.
			chmodSync(system, 0o755);
			await running(makeApp(system, "1.0.0", { from: process.execPath }));
			expect(await launch(join(disk, `${NAME}.app`))).toBe(true);
			await openedWith(inSystem());
		}, 60_000);
	});

	describe("someone else installs meanwhile", () => {
		const replaceBy = (there: string, options?: Parameters<typeof makeApp>[2]) => {
			rmSync(inSystem(), { recursive: true });
			makeApp(system, there, options);
		};

		for (const [what, there, id] of [["a newer version", "3.0.0", ID], ["another app", "1.0.0", "com.example.other"]] as const) {
			test(`${what}, during the copy: it stays`, async () => {
				makeApp(system, "1.0.0");
				const exec: Run = async (argv) => {
					if (argv[0] === "/usr/bin/ditto") replaceBy(there, { id });
					return runTool(argv);
				};
				await stays(launch(onDisk("2.0.0"), { exec }), /changed meanwhile/);
				expect(run("/usr/bin/plutil", "-p", join(inSystem(), "Contents/Info.plist"))).toContain(`"${id}"`);
				expect(version(inSystem())).toBe(there);
				nothingElse();
			});

			test(`${what}, just before they trade places: it gets its place back`, async () => {
				makeApp(system, "1.0.0");
				const exec = onceDecided(() => replaceBy(there, { id }));
				await stays(launch(onDisk("2.0.0"), { exec }), /changed meanwhile/);
				expect(run("/usr/bin/plutil", "-p", join(inSystem(), "Contents/Info.plist"))).toContain(`"${id}"`);
				expect(version(inSystem())).toBe(there);
				expect(verifies(inSystem())).toBe(true);
				nothingElse();
			});
		}

		test("one more while it gets its place back: neither is deleted", async () => {
			makeApp(system, "1.0.0");
			const exec: Run = async (argv) => {
				const result = await decided(argv);
				if (argv[0] === "/usr/bin/plutil" && argv.at(-1)!.includes("/copy.app/")) replaceBy("4.0.0");
				return result;
			};
			const decided = onceDecided(() => replaceBy("3.0.0"));
			await stays(launch(onDisk("2.0.0"), { exec }), /changed meanwhile.*kept in/);
			expect(version(inSystem())).toBe("3.0.0");
			const kept = readdirSync(system).find((name) => name.startsWith(`.${ID}.kept-`))!;
			expect(version(join(system, kept, "copy.app"))).toBe("4.0.0");
		});

		test("two launches of this app: one after the other, and the newer one is what stays", async () => {
			makeApp(system, "1.0.0");
			const newer = makeApp(join(root, "disk 2"), "3.0.0");
			chmodSync(dirname(newer), 0o555);
			let second: Promise<boolean> | undefined;
			const exec: Run = async (argv) => {
				// Time enough for the other one to be done, if nothing held it.
				if (argv[0] === "/usr/bin/ditto") await Promise.race([(second = launch(newer)), Bun.sleep(1500)]);
				return runTool(argv);
			};
			expect(await launch(onDisk("2.0.0"), { exec })).toBe(true);
			expect(await second).toBe(true);
			await waitFor(() => openings().length === 2);
			expect(version(inSystem())).toBe("3.0.0");
			expect(verifies(inSystem())).toBe(true);
			nothingElse();
		});
	});

	describe("what fails leaves everything as it was", () => {
		const failing = (tool: string, act: (argv: string[]) => void = () => {}): Run => async (argv) => {
			if (!argv.join(" ").includes(tool)) return runTool(argv);
			act(argv);
			return { code: 1, out: "no space left" };
		};

		test("the copy", async () => {
			makeApp(system, "1.0.0");
			const exec = failing("ditto", (argv) => mkdirSync(join(argv.at(-1)!, "Contents"), { recursive: true }));
			await stays(launch(onDisk("1.1.0"), { exec }), /ditto failed: no space left/);
			expect(version(inSystem())).toBe("1.0.0");
			expect(verifies(inSystem())).toBe(true);
			nothingElse();
		});

		test("a copy that isn't what was signed", async () => {
			makeApp(system, "1.0.0");
			const exec: Run = async (argv) => {
				const result = await runTool(argv);
				if (argv[0] === "/usr/bin/ditto") appendFileSync(join(argv.at(-1)!, "Contents/Resources/version.txt"), "tampered");
				return result;
			};
			await stays(launch(onDisk("1.1.0"), { exec }), /codesign failed: .*sealed resource/);
			expect(version(inSystem())).toBe("1.0.0");
			nothingElse();
		});

		test("a link that leaves the app: refused, and what it leads to isn't touched", async () => {
			const outside = join(root, "outside");
			writeFileSync(outside, "");
			quarantine(outside);
			await stays(launch(onDisk("1.0.0", { extra: (app) => symlinkSync(outside, join(app, "Contents/Resources/link")) })), /codesign failed: .*symbolic link/);
			expect(quarantined(outside)).toBe(true);
			nothingElse();
		});

		test("something else took the place during the copy: it isn't overwritten", async () => {
			const exec: Run = async (argv) => {
				if (argv[0] === "/usr/bin/ditto") makeApp(system, "0.1.0", { id: "com.example.other" });
				return runTool(argv);
			};
			await stays(launch(onDisk("1.1.0"), { exec }), /can't put it at .* \(errno 17\)/);
			expect(version(inSystem())).toBe("0.1.0");
			nothingElse();
		});

		test("the departure can't be written down: it doesn't leave, a loop couldn't be told", async () => {
			writeFileSync(join(root, "home/file"), "");
			await stays(launch(onDisk("1.0.0"), { dataDir: join(root, "home/file/data") }), /wasn't moved/);
		});

		test("another app's bundle around this one", async () => {
			await stays(launch(onDisk("1.0.0", { id: "com.example.other" })), /doesn't say dev\.kitop\.move-test/);
		});
	});

	test("a copy cut short an hour ago goes, a recent one may still be at work", async () => {
		const [stale, whole, recent, other, displaced, dated, nameless] = [`.${ID}.move-aaaaaa`, `.${ID}.move-cccccc`, `.${ID}.move-bbbbbb`, ".com.example.move-aaaaaa", `.${ID}.move-dddddd`, `.${ID}.move-eeeeee`, `.${ID}.move-ffffff`].map((name) => join(system, name));
		for (const folder of [stale!, recent!, other!]) mkdirSync(join(folder, "copy.app"), { recursive: true });
		makeApp(whole!, "0.9.0", { name: "copy" });
		makeApp(displaced!, "3.0.0", { name: "copy", id: "com.example.other" }); // it came there just before the swap, and the power went
		const its = join(makeApp(dated!, "2.1", { name: "copy", id: "com.example.other" }), "Contents/Info.plist"); // not semver, nor JSON
		writeFileSync(its, readFileSync(its, "utf8").replace("</dict>", "<key>Built</key><date>2026-01-01T00:00:00Z</date></dict>"));
		writeFileSync(join(makeApp(nameless!, "1.0.0", { name: "copy" }), "Contents/Info.plist"), "whose?");
		for (const folder of [stale!, whole!, other!, displaced!, dated!, nameless!]) utimesSync(folder, 0, 0);
		expect(await launch(onDisk("1.0.0"))).toBe(true);
		await openedWith("-n", inSystem());
		expect(readdirSync(system).sort()).toEqual([basename(recent!), basename(other!), basename(displaced!), basename(dated!), basename(nameless!), basename(inSystem())].sort());
	});

	test("opened at the wrong place again and again: it stops trying, for this version", async () => {
		const app = onDisk("1.0.0");
		for (let i = 0; i < 2; i++) {
			expect(await launch(app)).toBe(true);
			await openedWith("-n", inSystem());
		}
		quits = 0;
		await stays(launch(app), /2 times and came back/);
		// Not only just after.
		const file = join(data, ".move-to-applications");
		writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: 0 }));
		await stays(launch(app), /2 times and came back/);

		chmodSync(disk, 0o755);
		rmSync(app, { recursive: true });
		expect(await launch(onDisk("1.1.0"))).toBe(true);
		await openedWith("-n", inSystem());
		expect(version(inSystem())).toBe("1.1.0");
	});

	test("the one there doesn't open, for a newer macOS for example: this one comes back with its links, and stays", async () => {
		const newer = makeApp(system, "2.0.0"), app = onDisk("1.0.0"), link = "my-app://note/1?a='b'";
		const open = join(root, "refuses");
		writeFileSync(open, `#!/bin/sh\n'${join(root, "open")}' "$@"\ncase "$*" in *'${newer}'*) exit 1;; esac\n`);
		chmodSync(open, 0o755);
		expect(await launch(app, { open }, ["--flag"], [link])).toBe(true);
		await waitFor(() => openings().length === 2);
		expect(openings()).toEqual([newer, app].map((path) => ["-n", "-a", path, link, "--args", "--flag"]));
		rmSync(opened);
		quits = 0;
		for (let i = 0; i < 2; i++) await stays(launch(app, { open }), /\.app doesn't open/);
	});

	test("opened from the disk image now and then: no loop to see there", async () => {
		const app = onDisk("1.0.0");
		const file = join(data, ".move-to-applications");
		for (let i = 0; i < 4; i++) {
			expect(await launch(app)).toBe(true);
			await openedWith("-n", inSystem());
			writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: Date.now() - 120_000 }));
		}
	});

	// The real thing: main.ts in a compiled app, on a read-only image, at an App Translocation address.
	test("a built app on a .dmg leaves before its server, and runs from Applications", async () => {
		const [image, mount, started, lib] = [join(root, "app.dmg"), join(root, "AppTranslocation/6E5A/d"), join(root, "started"), join(root, "libstub.dylib")];
		const home = join(root, "home");
		const entry = join(root, "entry.ts");
		writeFileSync(
			entry,
			`import { appendFileSync } from "node:fs";
			import { runShell } from ${JSON.stringify(join(import.meta.dir, "../main.ts"))};
			await runShell({ appName: ${JSON.stringify(NAME)}, identifier: ${JSON.stringify(ID)}, version: "1.0.0", lib: ${JSON.stringify(lib)},
				update: { manifestUrl: "https://example.com/update.json", publicKey: "AAAA", moveToApplications: process.env.MOVE !== "0" },
				// As far as it goes here: the server, had it stayed.
				createWorker() { appendFileSync(${JSON.stringify(started)}, process.execPath + "\\n"); process.exit(7); } });`,
		);
		// In place of the native library, which would wait for the system here.
		writeFileSync(join(root, "stub.c"), `#include <string.h>\n#include <stdlib.h>\nchar *shell_opened_with(int ms) { return strdup("[\\"my-app://\u00e9\\"]"); }\nvoid shell_free(void *p) { free(p); }\n`);
		run("/usr/bin/cc", "-dynamiclib", "-o", lib, join(root, "stub.c"));
		const binary = join(root, "binary");
		const built = await Bun.build({
			entrypoints: [entry],
			compile: { outfile: binary },
			plugins: [
				{
					name: "not the real folders",
					setup(build) {
						build.onLoad({ filter: /updater\/applications\.ts$/ }, async ({ path }) => {
							const source = await Bun.file(path).text();
							const contents = source.replace('"/Applications"', JSON.stringify(system)).replace('"/usr/bin/open"', JSON.stringify(join(root, "open")));
							if (contents.includes('"/Applications"') || contents.includes('"/usr/bin/open"') || contents === source) throw new Error("the real folders are still in there");
							return { contents, loader: "ts" };
						});
					},
				},
			],
		});
		expect(built.success).toBe(true);
		makeApp(disk, "1.0.0", { from: binary });
		mkdirSync(mount, { recursive: true });
		// "Resource busy", now and then, on GitHub's Macs.
		for (let left = 3; ; left--) {
			try {
				run("/usr/bin/hdiutil", "create", "-ov", "-volname", "Move test", "-srcfolder", disk, "-fs", "HFS+", "-format", "UDRO", image);
				break;
			} catch (error) {
				if (!left) throw error;
				await Bun.sleep(3000);
			}
		}
		run("/usr/bin/hdiutil", "attach", "-quiet", "-nobrowse", "-readonly", "-mountpoint", mount, image);
		try {
			const start = async (app: string, env: Record<string, string> = {}) => {
				const child = Bun.spawn([join(app, "Contents/MacOS", EXE), "a b"], { cwd: root, env: { HOME: home, PATH: "/usr/bin:/bin", KITOP_LOG: "file", ...env }, stdout: "ignore", stderr: "ignore" });
				children.push(child);
				return child.exited;
			};
			// As the image has it: HFS+ takes the é apart.
			const there = realpathSync(join(mount, `${NAME}.app`));
			const log = join(home, "Library/Logs", ID, "app.log");

			// Without the option, as before: straight to the server.
			expect(await start(there, { MOVE: "0" })).toBe(7);
			expect(readFileSync(started, "utf8")).toBe(`${there}/Contents/MacOS/${EXE}\n`);
			expect([readdirSync(system), existsSync(log), existsSync(data)]).toEqual([[], false, false]);
			rmSync(started);

			expect(await start(there)).toBe(0);
			await openedWith("-n", "-a", inSystem(), "my-app://é", "--args", "a b");
			expect(existsSync(started)).toBe(false); // no server, so nothing to mistake for a crash
			expect(readFileSync(log, "utf8")).toContain(`copied ${there} to ${inSystem()}`);
			expect(readFileSync(log, "utf8")).not.toMatch(/fatal|error/);
			expect(readdirSync(data)).toEqual([".move-to-applications"]);
			expect(verifies(inSystem())).toBe(true);

			// What \`open\` would have started.
			expect(await start(inSystem())).toBe(7);
			expect(readFileSync(started, "utf8")).toBe(`${inSystem()}/Contents/MacOS/${EXE}\n`);
			expect(readdirSync(data)).toEqual([]);
			expect(openings()).toEqual([]);
		} finally {
			// Busy for a moment after what ran from it.
			await waitFor(() => Bun.spawnSync(["/usr/bin/hdiutil", "detach", "-quiet", mount]).exitCode === 0, 30_000);
		}
	}, 180_000);
});
