// `update.moveToApplications` for real, macOS: the .dmg of what packages/shell/test/update-real/build.sh
// built is mounted, the app in it is opened the way the Finder does, and what runs in the end is a
// copy in Applications, which updates itself.
//   UPDATE_E2E=<work dir> bun test --timeout 180000 tests/applications-real.test.ts
// Skipped unless UPDATE_E2E is set (CI: .github/workflows/update-test.yml). It installs the app in this
// Mac's own /Applications or ~/Applications, deletes it with its data, and opens it. So it refuses to
// start anywhere but on a CI machine, or if the app or its data is already there.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { appDirs } from '../../../packages/shell/src/os.ts';
import { assertDisposable } from '../../../packages/shell/src/updater/test-utils.ts';

const W = process.env.UPDATE_E2E ?? '';
const PORT = 47992;
const APP = 'Svelte Notes.app';
const folders = ['/Applications', join(homedir(), 'Applications')];
const places = folders.map((folder) => join(folder, APP));
const mount = join(W, 'disk');
const downloads = join(W, 'downloads');
const probeFile = join(W, 'move-probe.log');
const dirs = appDirs('dev.kitop.notes');
const logFile = join(dirs.logs, 'app.log');
const ACTIVE = !!W && process.platform === 'darwin';
// Here, before any hook: even the first `clean()` deletes them.
if (ACTIVE) assertDisposable([...places, dirs.data, dirs.logs]);

const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : '');
const probe = () => read(probeFile);
const log = () => read(logFile);
/** The links and documents the running app was given. */
const opened = () => read(`${probeFile}.opened`).split('\n').filter(Boolean);

function run(...argv: string[]) {
	const { exitCode, stdout, stderr } = Bun.spawnSync(argv);
	if (exitCode !== 0) throw new Error(`${argv.join(' ')}: ${stderr}${stdout}`);
	return stdout.toString().trim();
}

/** Every process of the app: its pid and where it runs from. */
const processes = () =>
	Bun.spawnSync(['pgrep', '-x', 'SvelteNotes'])
		.stdout.toString()
		.split('\n')
		.filter(Boolean)
		.map((pid) => ({ pid, from: Bun.spawnSync(['ps', '-ww', '-o', 'comm=', '-p', pid]).stdout.toString().trim() }));

async function until(what: string, fn: () => unknown, ms = 90_000) {
	const end = Date.now() + ms;
	while (!fn()) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}\nprobe: ${probe()}\nrunning: ${JSON.stringify(processes())}\nin Applications: ${places.filter((place) => existsSync(place))}\napp log: ${log().slice(-3000)}`);
		await Bun.sleep(200);
	}
}

/** Every file of an app, its mode and its hash. */
function contents(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (path: string) => {
		const st = lstatSync(path);
		if (st.isDirectory()) return readdirSync(path).forEach((name) => walk(join(path, name)));
		out[relative(root, path)] = `${st.mode & 0o777} ${st.isSymbolicLink() ? 'link' : createHash('sha256').update(readFileSync(path)).digest('hex')}`;
	};
	walk(root);
	return out;
}

/** `open` starts apps with launchd's environment, not this test's. `update`: check the feed and install. */
function probing(update: boolean) {
	run('launchctl', 'setenv', 'NOTES_UPDATE_PROBE', update ? '1' : 'version');
	run('launchctl', 'setenv', 'NOTES_UPDATE_PROBE_LOG', probeFile);
}

function insert(version: 'a' | 'b') {
	mkdirSync(mount, { recursive: true });
	run('hdiutil', 'attach', '-quiet', '-nobrowse', '-readonly', '-mountpoint', mount, join(W, version, 'app.dmg'));
	return join(mount, APP);
}

/** Refused while something still runs from the disk, or has it as its folder. */
async function eject() {
	await until('the disk to be free', () => Bun.spawnSync(['hdiutil', 'detach', '-quiet', mount]).exitCode === 0, 30_000);
}

/** One process, from Applications, which has shown its page. Where that is. */
async function settled(version: string) {
	await until(`${version} to run`, () => probe().includes(`started ${version}`));
	await until('it to be the only one', () => processes().length === 1);
	const { from } = processes()[0]!;
	const place = places.find((place) => from.startsWith(`${place}/Contents/MacOS/`));
	if (!place) throw new Error(`it runs from ${from}\napp log: ${log()}`);
	expect(log()).not.toContain('fatal');
	// Nothing half copied, and nothing to remember.
	for (const folder of folders) if (existsSync(folder)) expect(readdirSync(folder).filter((name) => name.startsWith('.dev.kitop.notes'))).toEqual([]);
	expect(existsSync(join(dirs.data, '.move-to-applications'))).toBe(false);
	return place;
}

describe.skipIf(!ACTIVE)('opened from its .dmg', () => {
	let feed: ReturnType<typeof Bun.serve> | undefined;

	async function clean() {
		feed?.stop(true);
		feed = undefined;
		// By its exact name, and only on a CI runner: see assertDisposable() above.
		Bun.spawnSync(['pkill', '-9', '-x', 'SvelteNotes']);
		await until('the app to be gone', () => !processes().length, 10_000);
		if (Bun.spawnSync(['mount']).stdout.toString().includes(` on ${mount} (`)) await eject();
		for (const path of [...places, downloads, dirs.data, dirs.logs, probeFile, `${probeFile}.opened`]) rmSync(path, { recursive: true, force: true });
		for (const name of ['NOTES_UPDATE_PROBE', 'NOTES_UPDATE_PROBE_LOG']) Bun.spawnSync(['launchctl', 'unsetenv', name]);
	}
	beforeEach(clean);
	afterEach(clean);

	test('0.1.0 moves to Applications, runs from there, and updates itself to 0.2.0', async () => {
		probing(true);
		feed = Bun.serve({ hostname: '127.0.0.1', port: PORT, fetch: (req) => new Response(Bun.file(join(W, 'feed-b', decodeURIComponent(new URL(req.url).pathname)))) });
		run('open', insert('a'));
		await until('0.2.0 to find itself current', () => probe().includes('started 0.2.0\ncheck none'));
		const place = await settled('0.2.0');
		console.log('[move] app log\n', log());
		expect(log()).toContain(`to ${place}: opening it from there`);
		expect(contents(place)).toEqual(contents(join(W, 'b/app.app')));
		await eject();
	}, 180_000);

	test('an older one in Applications is replaced', async () => {
		probing(false);
		run('ditto', join(W, 'a/app.app'), places[0]!);
		run('open', insert('b'));
		expect(await settled('0.2.0')).toBe(places[0]!);
		expect(contents(places[0]!)).toEqual(contents(join(W, 'b/app.app')));
		await eject();
	}, 180_000);

	test('the one in Applications is already open: it comes forward, and stays the only one', async () => {
		probing(false);
		run('ditto', join(W, 'b/app.app'), places[0]!);
		run('open', places[0]!);
		await settled('0.2.0');
		const [before] = processes();
		run('open', insert('a'));
		await until('0.1.0 to leave the place to it', () => log().includes('is already open: bringing it forward'));
		await Bun.sleep(5000); // a second one would have started by now
		expect(processes()).toEqual([before!]);
		expect(contents(places[0]!)).toEqual(contents(join(W, 'b/app.app')));
		await eject();
	}, 180_000);

	test('what it was opened with goes to the one in Applications', async () => {
		probing(false);
		const app = insert('a'), link = 'svelte-notes://note/1?from=mail&q=%22a%20b%22#top';
		run('open', '-a', app, link);
		await settled('0.1.0');
		await until('the link', () => opened().includes(link), 20_000);
		// Started from there by a document this time, with the first one still running.
		const doc = join(W, 'a note.md');
		writeFileSync(doc, '# hello\n');
		run('open', '-n', '-a', app, doc);
		await until('the document', () => opened().includes(doc), 20_000);
		expect(opened()).toEqual([link, doc]);
		await until('it to be the only one', () => processes().length === 1);
		await eject();
	}, 180_000);

	// A download the user has accepted to open (0x0040), still where the browser left it: macOS runs it at
	// an App Translocation address. A Mac that wants more than that attribute refuses to start it, and
	// then there's nothing to see here: the log says which it was.
	test('run translocated, where this Mac lets a quarantined app start', async () => {
		probing(false);
		const app = join(downloads, APP);
		mkdirSync(downloads);
		run('ditto', join(W, 'a/app.app'), app);
		run('xattr', '-wr', 'com.apple.quarantine', '00c1;00000000;Safari;11111111-1111-1111-1111-111111111111', app);
		const opened = Bun.spawnSync(['open', app]);
		await until('it to start', () => probe() || processes().length || log(), 30_000).catch(() => {});
		if (!probe() && !processes().length && !log()) return console.log(`[move] NOT TESTED: this Mac didn't start the quarantined app (open: ${opened.exitCode} ${opened.stderr})`);
		const place = await settled('0.1.0');
		console.log('[move] translocated\n', log());
		expect(log()).toMatch(/copied \S*\/AppTranslocation\/.* to /);
		expect(Bun.spawnSync(['xattr', '-lrs', place]).stdout.toString()).not.toContain('com.apple.quarantine');
		expect(contents(place)).toEqual(contents(join(W, 'a/app.app')));
	}, 180_000);
});
