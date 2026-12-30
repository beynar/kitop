// A real update on macOS or Windows, from what packages/shell/test/update-real/build.sh built: an
// installed 0.1.0 checks a signed feed, downloads, applies and relaunches through the helper, and
// what runs after is asked for its version. Then a 0.3.0 that crashes, and the 0.1.0 that comes back.
// Unsigned: signing takes real certificates.
//   UPDATE_E2E=<work dir> bun test --timeout 180000 tests/update-real.test.ts
// Skipped unless UPDATE_E2E is set (CI: .github/workflows/update-test.yml).
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { appDirs } from '../../../packages/shell/src/os.ts';
import { defaultDataDir } from '../../../packages/shell/src/updater/platform.ts';

const W = process.env.UPDATE_E2E ?? '';
const WINDOWS = process.platform === 'win32';
const OS = WINDOWS ? 'windows' : 'darwin';
const PORT = 47992;
const built = (dir: string) => join(W, dir, WINDOWS ? 'app' : 'app.app');
// Under a name of the user's, not the release's.
const target = join(W, 'installed', WINDOWS ? `Éric's Notes` : `Arnaud's Notes.app`);
const probeFile = join(W, 'probe.log');
const dataDir = defaultDataDir('dev.kitop.notes', OS);
const statePath = join(dataDir, 'state.json');
const helperPath = join(dataDir, 'helper.log');

const probe = () => (existsSync(probeFile) ? readFileSync(probeFile, 'utf8') : '');
// Windows can refuse a read while the file is being replaced. That isn't the file being gone.
function state() {
	try {
		return JSON.parse(readFileSync(statePath, 'utf8'));
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : { unreadable: String(e) };
	}
}
const helperLog = () => (existsSync(helperPath) ? readFileSync(helperPath, 'utf8') : '(no helper log)');
const appLogPath = join(appDirs('dev.kitop.notes').logs, 'app.log');
const appLog = () => (existsSync(appLogPath) ? readFileSync(appLogPath, 'utf8').slice(-2000) : '(no app log)');

function executable(app: string): string {
	if (WINDOWS) return join(app, readdirSync(app).find((f) => /\.exe$/i.test(f) && f !== 'Uninstall.exe')!);
	const dir = join(app, 'Contents/MacOS');
	const plist = readFileSync(join(app, 'Contents/Info.plist'), 'utf8');
	return join(dir, plist.match(/<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/)![1]!);
}

/** Every file of an install and its hash (and its mode, where modes mean something). */
function contents(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (path: string) => {
		const st = lstatSync(path);
		if (st.isDirectory()) return readdirSync(path).forEach((name) => walk(join(path, name)));
		const hash = st.isSymbolicLink() ? 'link' : createHash('sha256').update(readFileSync(path)).digest('hex');
		out[relative(root, path).replaceAll('\\', '/')] = WINDOWS ? hash : `${st.mode & 0o777} ${hash}`;
	};
	walk(root);
	return out;
}

/** What runs, without the backups an update keeps next to it on Windows. */
const active = () => Object.fromEntries(Object.entries(contents(target)).filter(([file]) => !/^[^/]*\.kitop-old(\/|$)/.test(file)));

/** The backups of an update, each under the name it had. */
function kept(moves: { dest: string; backup: string }[]) {
	const out: Record<string, string> = {};
	for (const m of moves) for (const [file, hash] of Object.entries(contents(m.backup))) out[[relative(target, m.dest).replaceAll('\\', '/'), file].filter(Boolean).join('/')] = hash;
	return out;
}

async function until(what: string, fn: () => unknown, ms = 90_000) {
	const end = Date.now() + ms;
	while (!fn()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}\nprobe: ${probe()}\nstate: ${JSON.stringify(state())}\nhelper: ${helperLog()}\nnext to the install: ${readdirSync(join(W, 'installed'))}\nrunning: ${running()}\napp log: ${appLog()}`);
		await Bun.sleep(200);
	}
}

function running() {
	if (!WINDOWS) return Bun.spawnSync(['pgrep', '-x', 'SvelteNotes']).exitCode === 0;
	return Bun.spawnSync(['tasklist', '/FI', 'IMAGENAME eq SvelteNotes.exe', '/NH']).stdout.toString().includes('SvelteNotes.exe');
}

// By their exact names, and only on a CI runner: UPDATE_E2E is never set elsewhere. WebView2 too: it
// was started from the install folder, and keeps that folder from being deleted.
async function stopApp() {
	if (WINDOWS) {
		Bun.spawnSync(['taskkill', '/F', '/IM', 'SvelteNotes.exe']);
		Bun.spawnSync(['taskkill', '/F', '/IM', 'msedgewebview2.exe']);
		Bun.spawnSync(['taskkill', '/F', '/IM', 'notepad.exe']);
	} else {
		Bun.spawnSync(['pkill', '-9', '-x', 'SvelteNotes']);
	}
	// Until it's gone, its single-instance lock sends the next launch away.
	for (let i = 0; i < 200 && running(); i++) await Bun.sleep(50);
}

/** 0.1.0 under the user's name, nothing left of an earlier run. */
function install() {
	rmSync(join(W, 'installed'), { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
	rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
	for (const file of [probeFile, `${probeFile}.go`]) rmSync(file, { force: true });
	for (const file of ['.crash-restarts', '.last-error', '.running']) rmSync(join(appDirs('dev.kitop.notes').data, file), { force: true });
	rmSync(appLogPath, { force: true });
	mkdirSync(join(W, 'installed'), { recursive: true });
	cpSync(built('a'), target, { recursive: true, verbatimSymlinks: true });
}

/** The window the user is in: another app's. */
const inFront = () =>
	WINDOWS
		? Bun.spawnSync(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', `Add-Type -Name U -Namespace Sd -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);'; $p = 0; [void][Sd.U]::GetWindowThreadProcessId([Sd.U]::GetForegroundWindow(), [ref]$p); (Get-Process -Id $p).ProcessName`]).stdout.toString().trim()
		: Bun.spawnSync(['osascript', '-e', 'tell application "System Events" to get name of first process whose frontmost is true']).stdout.toString().trim();

/** Windows: every window that comes to the front, however briefly, until stopped. A line each: the process, then its title. */
function watchFront() {
	const file = join(W, 'front.txt');
	for (const path of [file, `${file}.stop`]) rmSync(path, { force: true });
	const script = `Add-Type -Name W -Namespace Sd -MemberDefinition '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);'
$last = [IntPtr]::Zero
while (-not (Test-Path '${file}.stop')) {
  $h = [Sd.W]::GetForegroundWindow()
  if ($h -ne $last -and $h -ne [IntPtr]::Zero) {
    $p = 0; $s = New-Object System.Text.StringBuilder 300
    [void][Sd.W]::GetWindowThreadProcessId($h, [ref]$p); [void][Sd.W]::GetWindowText($h, $s, 300)
    [IO.File]::AppendAllText('${file}', "$((Get-Process -Id $p -ErrorAction SilentlyContinue).ProcessName) $s\`n")
    $last = $h
  }
  Start-Sleep -Milliseconds 5
}`;
	const watcher = Bun.spawn(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { stdout: 'inherit', stderr: 'inherit' });
	const seen = () => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : []);
	return {
		seen,
		async stop() {
			writeFileSync(`${file}.stop`, '');
			await watcher.exited;
			return seen();
		},
	};
}

/** 0.1.0 has 0.2.0 ready, and the user is in another app. */
async function staged(mode: 'background' | 'on-quit') {
	install();
	serve('feed-b');
	start({ NOTES_UPDATE_PROBE: mode });
	await until('0.2.0 to be ready', () => probe().includes('staged 0.2.0'));
	expect(running()).toBe(true); // the app goes on
	expect(contents(target)).toEqual(contents(built('a')));
}

let feed: ReturnType<typeof Bun.serve> | undefined;
function serve(dir: string) {
	const hits: string[] = [];
	feed = Bun.serve({
		hostname: '127.0.0.1',
		port: PORT,
		fetch(req) {
			const path = decodeURIComponent(new URL(req.url).pathname);
			hits.push(path);
			return new Response(Bun.file(join(W, dir, path)));
		},
	});
	return hits;
}

function start(env: Record<string, string> = {}) {
	Bun.spawn([executable(target)], {
		cwd: W,
		stdout: 'ignore',
		stderr: 'ignore',
		env: { ...process.env, NOTES_UPDATE_PROBE: '1', NOTES_UPDATE_PROBE_LOG: probeFile, ...env },
	});
}

/** 0.1.0 runs again, whole, knows what happened, and doesn't take 0.3.0 again. */
async function broughtBack(hits: string[], stagingDir: string) {
	expect(state()).toMatchObject({ phase: 'rolled-back', from: '0.1.0', to: '0.3.0', attempts: 2 });
	expect(running()).toBe(true);
	console.log('[update] helper', helperLog());
	// Byte for byte, and nothing else on Windows, where the backups and the bad version lived next to it.
	expect(contents(target)).toEqual(contents(built('a')));
	expect(readdirSync(join(W, 'installed'))).toEqual([relative(join(W, 'installed'), target)]);
	expect(hits.filter((h) => h.endsWith('.tar.zst')).length).toBe(1);
	// Its page stays up: what's left of the update goes, and the state stays, so 0.3.0 stays skipped.
	await until('0.1.0 to clean up', () => !existsSync(stagingDir));
	expect(state()).toMatchObject({ phase: 'rolled-back', to: '0.3.0' });
}

describe.skipIf(!W)('a real update', () => {
	afterEach(async () => {
		feed?.stop(true);
		feed = undefined;
		await stopApp();
	});

	test('0.1.0 checks, downloads, applies 0.2.0, relaunches, and 0.2.0 is what runs', async () => {
		expect(contents(built('b'))).not.toEqual(contents(built('a')));
		install();
		const hits = serve('feed-b');
		start();
		await until('0.2.0 to run', () => probe().includes('started 0.2.0'));
		console.log('[update] feed asked for', hits);
		console.log('[update] state then', state());
		await until('0.2.0 to find itself current', () => probe().includes('check none'));
		expect(hits).toContain('/update.json');
		expect(hits.some((h) => h.endsWith('.sdpatch') || h.endsWith('.tar.zst'))).toBe(true);

		// A page stays up: healthy, and the backup goes.
		await until('the update to be confirmed', () => !state());
		expect(existsSync(`${target}.kitop-old`)).toBe(false);
		expect(existsSync(`${target}.kitop-new`)).toBe(false);
		console.log('[update] helper', helperLog());
		// Whole, byte for byte: nothing left of 0.1.0.
		expect(contents(target)).toEqual(contents(built('b')));
		expect(statSync(executable(target)).size).toBeGreaterThan(0);
	}, 180_000);

	test('0.2.0 is downloaded, then installs in the background: the app the user is in stays in front, and 0.2.0 is confirmed', async () => {
		const watch = WINDOWS ? watchFront() : null;
		if (watch) await until('the first window in front', () => watch.seen().length);
		await staged('background');
		if (WINDOWS) Bun.spawn(['notepad.exe']);
		else Bun.spawnSync(['open', '-a', 'TextEdit']);
		await until('another app to be in front', () => /notepad|textedit/i.test(inFront()), 20_000);
		const front = inFront();
		await Bun.sleep(1000);
		const before = watch?.seen().length ?? 0;
		writeFileSync(`${probeFile}.go`, '');
		await until('0.1.0 to have gone', () => state());
		// Nobody looks: on macOS, the screen is off by the time it opens. Its page has to load all the same.
		if (!WINDOWS) Bun.spawnSync(['pmset', 'displaysleepnow']);
		await until('0.2.0 to run', () => probe().includes('started 0.2.0'));
		await until('the update to be confirmed', () => !state());
		if (!WINDOWS) Bun.spawnSync(['caffeinate', '-u', '-t', '2']);
		expect(inFront()).toBe(front);
		if (watch) {
			const seen = await watch.stop();
			console.log('[update] in front, then once it installs', seen.slice(0, before), seen.slice(before));
			expect(seen.slice(before)).toEqual([]);
			// Nor a console, for what kitop runs at its start and while it downloads.
			expect(seen.filter((one) => /\\(reg|tar|powershell|tasklist)\.exe/i.test(one))).toEqual([]);
		}
		expect(running()).toBe(true);
		expect(existsSync(join(dataDir, 'relaunch.json'))).toBe(false); // where it was: read
		expect(contents(target)).toEqual(contents(built('b')));
	}, 180_000);

	test('ready, and the user quits: 0.2.0 takes its place, and the app stays closed', async () => {
		await staged('on-quit');
		writeFileSync(`${probeFile}.go`, '');
		await until('0.2.0 to be in place', () => state()?.phase === 'applied');
		await Bun.sleep(3000);
		expect(running()).toBe(false);
		expect(probe()).toContain('started 0.1.0'); // the last one to have run
		expect(active()).toEqual(contents(built('b')));
		start();
		await until('0.2.0 to find itself current', () => probe().includes('started 0.2.0\ncheck none'));
		await until('the update to be confirmed', () => !state());
		expect(contents(target)).toEqual(contents(built('b')));
	}, 180_000);

	test('… and opens it again at once, while it is being replaced: 0.2.0 opens', async () => {
		await staged('on-quit');
		writeFileSync(`${probeFile}.go`, '');
		await until('the helper to be there', () => state());
		// 0.1.0 is on its way out: as soon as it has gone, and then again.
		for (let i = 0; i < 400 && running(); i++) await Bun.sleep(10);
		start();
		await until('0.2.0 to run', () => probe().includes('started 0.2.0'));
		await until('the update to be confirmed', () => !state());
		expect(running()).toBe(true);
		expect(contents(target)).toEqual(contents(built('b')));
		console.log('[update] app log', appLog());
	}, 180_000);

	test('a 0.3.0 that crashes at once: 0.1.0 comes back at the next launch', async () => {
		expect(contents(built('c'))).not.toEqual(contents(built('b')));
		install();
		const hits = serve('feed-c');
		start();

		// The helper relaunches it, it counts one start and dies before any page.
		await until('0.3.0 to count its first start', () => state()?.phase === 'applied' && state()?.attempts === 1);
		await until('0.3.0 to crash', () => !running());
		const { moves, stagingDir } = state();
		expect(active()).toEqual(contents(built('c')));
		expect(kept(moves)).toEqual(contents(built('a')));
		expect(probe()).toBe('started 0.1.0\ncheck 0.3.0\n');

		// The user starts it again: that second start restores 0.1.0 and hands over to it.
		start();
		await until('0.1.0 to run again', () => probe().includes('check none'));
		expect(probe()).toBe('started 0.1.0\ncheck none\n');
		await broughtBack(hits, stagingDir);
	}, 180_000);

	test('a 0.3.0 whose server dies while it loads: the app restarts itself, and 0.1.0 comes back', async () => {
		install();
		const hits = serve('feed-c');
		let stagingDir = '';
		start({ NOTES_UPDATE_CRASH: 'throw' });
		await until('0.3.0 to be applied', () => (stagingDir = state()?.stagingDir ?? ''));
		// On macOS the app restarts itself through `open`, without this test's environment: no probe to
		// ask, so what says 0.1.0 runs is what it does once its page is up.
		await until('0.1.0 to come back, with nobody starting anything', () => state()?.phase === 'rolled-back' && !existsSync(stagingDir));
		if (WINDOWS) await until('0.1.0 to answer', () => probe().includes('check none'));
		await broughtBack(hits, stagingDir);
	}, 180_000);

	/** What a power cut can leave on Windows: 0.2.0's executable, and the other files at neither place. shell.dll
	 *  is one of them, and nothing shows without it. */
	function cutShort() {
		install();
		const exe = relative(target, executable(target));
		const moves = readdirSync(built('b')).map((name) => {
			const dest = join(target, name), backup = `${dest}.kitop-old`, via = `${dest}.kitop-new`, existed = existsSync(dest);
			if (existed) renameSync(dest, backup);
			cpSync(join(built('b'), name), name === exe ? dest : via, { recursive: true });
			return { src: join(W, 'staged', name), dest, backup, existed, via };
		});
		expect(existsSync(join(target, 'shell.dll'))).toBe(false);
		const state = { from: '0.1.0', to: '0.2.0', attempts: 0, platform: 'win32', moves, stagingDir: join(W, 'staged'), updatedAt: '2026-01-01T00:00:00.000Z' };
		mkdirSync(dataDir, { recursive: true });
		writeFileSync(statePath, JSON.stringify({ ...state, phase: 'applying' }));
		writeFileSync(`${statePath}.next`, JSON.stringify({ ...state, phase: 'applied' }));
	}

	test.skipIf(!WINDOWS)('cut short between two files: the next start puts the others in place, then opens', async () => {
		cutShort();
		const hits = serve('feed-b');
		start();
		await until('0.2.0 to find itself current', () => probe().includes('check none'));
		expect(hits).toEqual(['/update.json']);
		await until('the update to be confirmed', () => !state());
		expect(contents(target)).toEqual(contents(built('b')));
	}, 180_000);

	test.skipIf(!WINDOWS)('…and with one of them lost: 0.1.0 comes back whole, and is updated again', async () => {
		cutShort();
		rmSync(join(target, 'shell.dll.kitop-new'));
		const hits = serve('feed-b');
		start();
		await until('0.2.0 to find itself current', () => probe().includes('check none'));
		// Each start writes the probe again: what was downloaded says that 0.1.0 ran before it.
		expect(hits.some((h) => h.endsWith('.sdpatch') || h.endsWith('.tar.zst'))).toBe(true);
		await until('the update to be confirmed', () => !state());
		expect(contents(target)).toEqual(contents(built('b')));
	}, 180_000);

	// Not an update: 0.3.0 as it is, and nothing to go back to. macOS restarts it through `open`, which
	// passes on launchd's environment, not this test's.
	test('a server that keeps dying: a few restarts, then the app says so and stops trying', async () => {
		install();
		rmSync(target, { recursive: true, force: true });
		cpSync(built('c'), target, { recursive: true, verbatimSymlinks: true });
		if (!WINDOWS) Bun.spawnSync(['launchctl', 'setenv', 'NOTES_UPDATE_CRASH', 'throw']);
		try {
			const restarts = join(appDirs('dev.kitop.notes').data, '.crash-restarts');
			const count = () => (existsSync(restarts) ? JSON.parse(readFileSync(restarts, 'utf8')).length : 0);
			let most = 0;
			start({ NOTES_UPDATE_CRASH: 'throw' });
			await until('the restarts to stop', () => {
				most = Math.max(most, count());
				return most === 3 && count() === 0;
			});
			expect(existsSync(join(appDirs('dev.kitop.notes').data, '.last-error'))).toBe(true);
			// On screen for the user to read, and not going anywhere: no restart behind it.
			// tasklist's other columns change by themselves: its memory use, for one.
			const pids = () =>
				(WINDOWS ? Bun.spawnSync(['tasklist', '/FI', 'IMAGENAME eq SvelteNotes.exe', '/NH', '/FO', 'CSV']).stdout.toString().trim().split('\n').map((line) => line.split(',')[1]) : Bun.spawnSync(['pgrep', '-x', 'SvelteNotes']).stdout.toString().trim().split('\n')).join();
			await until('the last one to be the only one', () => pids() && !pids().includes(','));
			const shown = pids();
			await Bun.sleep(6000);
			expect(pids()).toBe(shown);
			expect(count()).toBe(0);
			if (WINDOWS) {
				// The dialog belongs to the main window, whose title is what the process reports as its own.
				const script = `Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes; $a = [System.Windows.Automation.AutomationElement]; $p = New-Object System.Windows.Automation.PropertyCondition($a::ProcessIdProperty, ${Number(shown.replaceAll('"', ''))}); $a::RootElement.FindAll([System.Windows.Automation.TreeScope]::Descendants, $p) | ForEach-Object { $_.Current.Name }`;
				const names = Bun.spawnSync(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script], { timeout: 60_000 }).stdout.toString();
				expect(names).toContain('stopped working');
			}
		} finally {
			if (!WINDOWS) Bun.spawnSync(['launchctl', 'unsetenv', 'NOTES_UPDATE_CRASH']);
		}
	}, 180_000);
});
