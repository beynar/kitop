// Real updates on Linux, from what test/docker/update.sh built and published: an installed 0.1.0
// checks a signed feed, downloads, applies and relaunches through the helper, and what runs after is
// asked for its version. Both for the app folder and the AppImage. Run as a normal user.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { launch } from 'kitop/test';
import { appDirs } from '../../src/os.ts';
import { defaultDataDir } from '../../src/updater/platform.ts';

const W = '/tmp/update';
const PROBE = '/tmp/upd/probe.log'; // examples/notes/src/lib/server/update-probe.ts
const APPS = join(homedir(), 'Apps');
const dataDir = defaultDataDir('dev.kitop.notes', 'linux');
const statePath = join(dataDir, 'state.json');
const state = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null);
const probe = () => (existsSync(PROBE) ? readFileSync(PROBE, 'utf8') : '');
const running = () => Bun.spawnSync(['pgrep', '-x', 'svelte-notes']).exitCode === 0;
const helperLog = () => (existsSync(join(dataDir, 'helper.log')) ? readFileSync(join(dataDir, 'helper.log'), 'utf8') : '(no helper.log)');
const appLogPath = join(appDirs('dev.kitop.notes').logs, 'app.log');
const appLog = () => (existsSync(appLogPath) ? readFileSync(appLogPath, 'utf8').slice(-3000) : '(no app log)');
const hasAppImage = existsSync(`${W}/a/app.AppImage`);
// A plain container has no FUSE: the runtime then unpacks instead of mounting. Same $APPIMAGE, same $APPDIR contract.
const appImageEnv: Record<string, string> = existsSync('/dev/fuse') ? {} : { APPIMAGE_EXTRACT_AND_RUN: '1' };

/** Everything that makes two installs the same: paths, modes, bytes. */
function digest(path: string): string {
	const hash = createHash('sha256');
	const walk = (p: string, rel: string) => {
		const st = lstatSync(p);
		hash.update(`${rel}\0${st.mode & 0o777}\0`);
		if (st.isSymbolicLink()) hash.update(readlinkSync(p));
		else if (st.isDirectory()) for (const name of readdirSync(p).sort()) walk(join(p, name), `${rel}/${name}`);
		else hash.update(readFileSync(p));
	};
	walk(path, '');
	return hash.digest('hex');
}

async function until(what: string, fn: () => unknown, timeoutMs = 60_000) {
	const end = Date.now() + timeoutMs;
	while (!(await fn())) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${what}\nprobe: ${probe()}\nstate: ${JSON.stringify(state())}\nhelper: ${helperLog()}\nrunning: ${running()}\napp log: ${appLog()}`);
		await Bun.sleep(100);
	}
}

/** `file` in forty pieces, over two seconds or so. */
async function* slowly(file: string) {
	const bytes = await Bun.file(file).bytes();
	const size = Math.ceil(bytes.length / 40);
	for (let at = 0; at < bytes.length; at += size) {
		yield bytes.subarray(at, at + size);
		await Bun.sleep(50);
	}
}

/** The static host: the directory a release was published to. `slow`: its archives take a while. `without`: what it lost. */
function serve(dir: string, { slow = false, without }: { slow?: boolean; without?: RegExp } = {}) {
	const hits: string[] = [];
	const server = Bun.serve({
		hostname: '127.0.0.1',
		port: 47991,
		fetch(req) {
			const path = decodeURIComponent(new URL(req.url).pathname);
			hits.push(path);
			if (without?.test(path)) return new Response('gone', { status: 404 });
			if (slow && path.endsWith('.tar.zst')) return new Response(slowly(join(W, dir, path)) as never);
			return new Response(Bun.file(join(W, dir, path)));
		}
	});
	return { hits, stop: () => server.stop(true) };
}

function start(exe: string, env: Record<string, string> = {}) {
	Bun.spawn([exe], { cwd: homedir(), stdout: 'ignore', stderr: 'ignore', env: { ...process.env, NOTES_UPDATE_PROBE: '1', ...appImageEnv, ...env } }).unref();
}

// Both installed under a name of the user's, not the release's.
const kinds = {
	folder: {
		target: join(APPS, `Arnaud's Notes`),
		exe: join(APPS, `Arnaud's Notes`, 'svelte-notes'),
		built: (v: string) => `${W}/${v}/folder`,
		system: '/opt/Svelte Notes',
		archive: /-linux-(x64|arm64)\.tar\.zst$/
	},
	appimage: {
		target: join(APPS, 'notes.AppImage'),
		exe: join(APPS, 'notes.AppImage'),
		built: (v: string) => `${W}/${v}/app.AppImage`,
		system: '/opt/notes.AppImage',
		archive: /-appimage-(x64|arm64)\.tar\.zst$/
	}
};

function install(kind: (typeof kinds)[keyof typeof kinds]) {
	rmSync(APPS, { recursive: true, force: true });
	rmSync(dataDir, { recursive: true, force: true });
	for (const file of [PROBE, `${PROBE}.go`]) rmSync(file, { force: true });
	mkdirSync(APPS, { recursive: true });
	cpSync(kind.built('a'), kind.target, { recursive: true, verbatimSymlinks: true });
}

// pkill returns before the process is gone. Until it is, its single-instance lock sends the next launch away.
async function killApp() {
	Bun.spawnSync(['pkill', '-9', '-x', 'svelte-notes']);
	for (let i = 0; i < 200 && running(); i++) await Bun.sleep(25);
}

let feed: ReturnType<typeof serve> | undefined;
afterEach(async () => {
	feed?.stop();
	feed = undefined;
	await killApp();
});

/** In a page: installs, and keeps what it's told. The page goes with the app, so nothing waits for its end. */
const startInstall = `(async () => {
	const update = await host.update.check();
	globalThis.stop = new AbortController();
	globalThis.told = [];
	globalThis.ended = undefined;
	update.downloadAndInstall({ signal: stop.signal, onProgress: (p) => told.push(p) }).then(() => (ended = 'installed'), (e) => (ended = e.code));
	return update.version;
})()`;

for (const [name, kind] of Object.entries(kinds)) {
	describe.skipIf(name === 'appimage' && !hasAppImage)(name, () => {
		test('0.1.0 checks, downloads, applies 0.2.0, relaunches, and 0.2.0 is what runs', async () => {
			expect(digest(kind.built('b'))).not.toBe(digest(kind.built('a')));
			install(kind);
			// What an AppImage in the way hands down must not make the folder replace it (platform.ts).
			const other = join(APPS, 'Terminal.AppImage');
			writeFileSync(other, 'not ours');
			feed = serve('feed-b');
			start(kind.exe, name === 'folder' ? { APPIMAGE: other, APPDIR: '/tmp/.mount_other' } : {});

			await until('0.2.0 to run', () => probe().includes('started 0.2.0'));
			// Before its page has stayed up 5 s, which deletes the backup: hard links, to compare it after.
			const stateThen = state();
			const backup = `${APPS}/backup-then`;
			expect(Bun.spawnSync(['cp', '-al', `${kind.target}.kitop-old`, backup]).exitCode).toBe(0);
			expect(stateThen).toMatchObject({ phase: 'applied', from: '0.1.0', to: '0.2.0', attempts: 1 });
			await until('0.2.0 to find itself current', () => probe().includes('check none'));
			expect(running()).toBe(true);
			// Whole, byte for byte: nothing left of 0.1.0, through the delta patch for the folder.
			expect(digest(kind.target)).toBe(digest(kind.built('b')));
			expect(digest(backup)).toBe(digest(kind.built('a')));
			expect(feed.hits).toContain('/update.json');
			if (name === 'folder') {
				expect(feed.hits.some((h) => h.endsWith('.sdpatch'))).toBe(true);
				expect(feed.hits.some((h) => kind.archive.test(h))).toBe(false);
			} else {
				expect(feed.hits.some((h) => kind.archive.test(h))).toBe(true);
			}

			// A page stays up: healthy, and the backup goes.
			await until('the update to be confirmed', () => !state());
			expect(existsSync(`${kind.target}.kitop-old`)).toBe(false);
			expect(existsSync(`${kind.target}.kitop-new`)).toBe(false);
			expect(readFileSync(other, 'utf8')).toBe('not ours');
			if (name === 'appimage' && !appImageEnv.APPIMAGE_EXTRACT_AND_RUN) expect(Bun.spawnSync(['sh', '-c', 'grep -c "^[^ ]* /tmp/.mount_" /proc/mounts']).stdout.toString().trim()).not.toBe('0');
			expect(helperLog()).toContain('applied');
		});

		/** 0.1.0 runs, and has 0.2.0 ready. */
		async function staged(mode: 'background' | 'on-quit') {
			install(kind);
			feed?.stop();
			feed = serve('feed-b');
			start(kind.exe, { NOTES_UPDATE_PROBE: mode });
			await until('0.2.0 to be ready', () => probe().includes('staged 0.2.0'));
			expect(running()).toBe(true);
			expect(digest(kind.target)).toBe(digest(kind.built('a')));
		}
		const active = () => Bun.spawnSync(['xdotool', 'getactivewindow']).stdout.toString().trim();

		test('0.2.0 is downloaded, then installs in the background: the app the user is in keeps the keyboard', async () => {
			await staged('background');
			const other = Bun.spawn(['xmessage', 'another app'], { stdout: 'ignore', stderr: 'ignore' });
			try {
				await until('another app to be in front', () => Bun.spawnSync(['xdotool', 'getactivewindow', 'getwindowname']).stdout.toString().trim() === 'xmessage');
				const front = active();
				writeFileSync(`${PROBE}.go`, '');
				const seen = new Set<string>();
				await until('0.2.0 to run', () => (seen.add(active()), probe().includes('started 0.2.0')));
				await until('the update to be confirmed', () => (seen.add(active()), !state()));
				expect([...seen]).toEqual([front]);
				expect(running()).toBe(true);
				expect(existsSync(join(dataDir, 'relaunch.json'))).toBe(false); // where it was: read
				expect(digest(kind.target)).toBe(digest(kind.built('b')));
			} finally {
				other.kill();
			}
		});

		test('ready, and the user quits: 0.2.0 takes its place and the app stays closed, unless they open it at once', async () => {
			await staged('on-quit');
			writeFileSync(`${PROBE}.go`, '');
			await until('0.2.0 to be in place', () => state()?.phase === 'applied');
			await Bun.sleep(2000);
			expect(running()).toBe(false);
			expect(probe()).toContain('started 0.1.0'); // the last one to have run
			expect(digest(kind.target)).toBe(digest(kind.built('b')));
			start(kind.exe);
			await until('0.2.0 to find itself current', () => probe().includes('started 0.2.0\ncheck none'));
			await until('the update to be confirmed', () => !state());
			await killApp();

			await staged('on-quit');
			writeFileSync(`${PROBE}.go`, '');
			await until('the helper to be there', () => state());
			for (let i = 0; i < 400 && running(); i++) await Bun.sleep(10);
			start(kind.exe);
			await until('0.2.0 to run', () => probe().includes('started 0.2.0'));
			await until('the update to be confirmed', () => !state());
			expect(running()).toBe(true);
			expect(digest(kind.target)).toBe(digest(kind.built('b')));
		});

		test('a 0.3.0 that crashes: 0.1.0 comes back at the next launch, and 0.3.0 is not offered again', async () => {
			install(kind);
			feed = serve('feed-c');
			start(kind.exe);

			// The helper relaunches it, it counts one start and dies before any page.
			await until('0.3.0 to count its first start', () => state()?.phase === 'applied' && state()?.attempts === 1);
			await until('0.3.0 to crash', () => !running());
			expect(digest(kind.target)).toBe(digest(kind.built('c')));
			expect(digest(`${kind.target}.kitop-old`)).toBe(digest(kind.built('a')));
			expect(probe()).toBe('started 0.1.0\ncheck 0.3.0\n');

			// The user starts it again: that second start restores 0.1.0 and hands over to it.
			start(kind.exe);
			await until('0.1.0 to run again', () => probe().includes('check none'));
			expect(probe()).toBe('started 0.1.0\ncheck none\n');
			expect(running()).toBe(true);
			expect(state()).toMatchObject({ phase: 'rolled-back', from: '0.1.0', to: '0.3.0', attempts: 2 });
			expect(digest(kind.target)).toBe(digest(kind.built('a')));
			expect(existsSync(`${kind.target}.kitop-old`)).toBe(false);
			expect(existsSync(`${kind.target}.kitop-bad`)).toBe(false);

			// It can say what happened, at each launch until it's told that the user knows.
			await killApp();
			for (const failure of [{ version: '0.3.0', code: 'rolled_back', message: expect.stringContaining('restored 0.1.0') }, null]) {
				const app = await launch({ app: kind.target, env: appImageEnv });
				try {
					const status = await app.eval<{ progress: unknown; failure: unknown }>('host.update.status()');
					expect(status.progress).toBeNull();
					failure ? expect(status.failure).toMatchObject(failure) : expect(status.failure).toBeNull();
					expect(await app.eval('host.update.check()')).toBeNull();
					if (failure) await app.eval('host.update.dismissFailure()');
				} finally {
					await app.close();
				}
			}
			expect(state()).toMatchObject({ phase: 'rolled-back', to: '0.3.0' });
		});

		test('from a page: every window sees how far it is, a page that reloads stops nothing, and a cancel does', async () => {
			install(kind);
			// The folder's patch is gone from the host: the full archive takes over.
			feed = serve('feed-b', { slow: true, without: /\.sdpatch$/ });
			const app = await launch({ app: kind.target, env: appImageEnv });
			try {
				const { windowId } = await app.platform<{ windowId: number }>('window', 'create', { path: '/about', label: 'other', width: 400, height: 300 });
				const inOther = <T>(code: string) => app.platform<T>('webview', 'executeJavaScript', { windowId, code });
				await until('the other window', () => inOther(`document.documentElement.hasAttribute('data-desktop-hydrated')`).catch(() => false));
				await inOther(`host.update.progress; globalThis.seen = []; host.update.onProgress((p, error) => seen.push(p ?? error.code)); 0`);

				const started = Date.now();
				expect(await app.eval<string>(startInstall)).toBe('0.2.0');
				await until('the other window to follow', () => inOther<boolean>('host.update.progress?.fraction > 0.3'));
				const size = JSON.parse(readFileSync(`${W}/feed-b/update.json`, 'utf8')).artifacts[feed.hits.find((h) => kind.archive.test(h))!.includes('appimage') ? `appimage-${process.arch}` : `linux-${process.arch}`].size;
				expect(await inOther('({ ...host.update.progress })')).toMatchObject({ version: '0.2.0', phase: 'downloading', total: size, patch: false });
				await app.eval('stop.abort()');
				await until('it to be canceled', () => app.eval<boolean>('ended === "aborted"'));
				const told = await app.eval<{ phase: string; received: number; fraction: number; patch: boolean }[]>('told');
				if (name === 'folder') expect(told[0]).toMatchObject({ phase: 'downloading', received: 0, patch: true });
				const archive = told.filter((p) => !p.patch);
				expect(archive[0]).toMatchObject({ phase: 'downloading', received: 0, fraction: 0 });
				expect(archive.at(-1)!.fraction).toBeWithin(0.3, 1);
				expect(told.length).toBeLessThan((Date.now() - started) / 100 + 4); // ten a second at most
				await until('the other window to hear it', () => inOther<boolean>('seen.at(-1) === "aborted"'));
				expect(await inOther<unknown>('[host.update.progress, host.update.installError]')).toEqual([null, null]);
				expect(readdirSync(join(dataDir, 'staging', '0.2.0'))).toEqual([]);

				// Again, and the page that started it reloads.
				expect(await app.eval<string>(startInstall)).toBe('0.2.0');
				await until('the download to move', () => inOther<boolean>('host.update.progress?.fraction > 0.1'));
				await app.eval('setTimeout(() => location.reload(), 0), 0');
				// Asked again after a while: a question the page takes with it as it goes has no answer.
				const isNew = () => app.eval<boolean>(`typeof told === 'undefined' && document.documentElement.hasAttribute('data-desktop-hydrated')`).catch(() => false);
				await until('the page to be new', () => Promise.race([isNew(), Bun.sleep(2000).then(() => false)]));
				await until('the new page to follow', () => app.eval<boolean>(`host.update.progress?.phase === 'downloading'`));
				// Any window can cancel it: a call that joins it, and its signal.
				await inOther(startInstall);
				await inOther('stop.abort(), 0');
				await until('both to know', async () => (await inOther<string>('ended')) === 'aborted' && (await app.eval<boolean>('host.update.progress === null')));
				expect(running()).toBe(true);
				expect(state()).toBeNull();
				expect(digest(kind.target)).toBe(digest(kind.built('a')));
			} finally {
				await app.close();
			}
		});

		test('a swap that fails: the version that comes back says so until it is told, and 0.2.0 is offered again', async () => {
			install(kind);
			// An old backup that can't be deleted stops the helper before it moves anything.
			const stuck = `${kind.target}.kitop-old/stuck`;
			mkdirSync(stuck, { recursive: true });
			writeFileSync(join(stuck, 'file'), '');
			chmodSync(stuck, 0o555);
			feed = serve('feed-b');
			let app = await launch({ app: kind.target, env: appImageEnv });
			try {
				await app.eval(startInstall);
				await until('the helper to fail', () => existsSync(join(dataDir, 'helper.log')) && helperLog().includes('cannot remove the old backup'));
				// Relaunched by the helper, it connects to this test again.
				const failure = { version: '0.2.0', code: 'swap_failed', message: expect.stringContaining('previous version restored') };
				// A question asked while nothing is connected gets no answer: another one, a second later.
				await until('0.1.0 to say it failed', () => Promise.race([app.eval<boolean>('host.update.failure !== null').catch(() => false), Bun.sleep(1000)]));
				expect(await app.eval('({ ...host.update.failure })')).toMatchObject(failure);
				// A page has stayed up 5 s: the updater is done with it, not the user.
				await until('the launch to be confirmed', () => !state());
				expect((await app.eval<{ failure: unknown }>('host.update.status()')).failure).toMatchObject(failure);
				await app.close();
				await until('it to quit', () => !running());

				app = await launch({ app: kind.target, env: appImageEnv });
				expect((await app.eval<{ failure: unknown }>('host.update.status()')).failure).toMatchObject(failure);
				await app.eval('host.update.dismissFailure()');
				await app.close();
				await until('it to quit', () => !running());

				app = await launch({ app: kind.target, env: appImageEnv });
				expect((await app.eval<{ failure: unknown }>('host.update.status()')).failure).toBeNull();
				expect((await app.eval<{ version: string }>('host.update.check()')).version).toBe('0.2.0');
				expect(digest(kind.target)).toBe(digest(kind.built('a')));
			} finally {
				chmodSync(stuck, 0o755);
				await app.close();
			}
		});

		test('a quit guard says no: the install waits for the app to quit, and asking again quits it', async () => {
			install(kind);
			feed = serve('feed-b');
			const app = await launch({ app: kind.target, env: appImageEnv });
			try {
				await app.eval(`globalThis.leave = false; globalThis.asked = 0; host.app.onQuitRequested(() => (asked++, leave ? 'quit' : 'cancel')); 0`);
				await app.eval(startInstall);
				await until('the guard to be asked', () => app.eval<boolean>('asked === 1'));
				expect(await app.eval<string>('ended')).toBe('installed');
				expect(await app.eval('[...new Set(told.map((p) => p.phase))]')).toEqual(['downloading', 'verifying', 'installing']);
				expect((await app.eval<{ progress: unknown }>('host.update.status()')).progress).toMatchObject({ version: '0.2.0', phase: 'installing', fraction: 1, patch: name === 'folder' });
				expect(state()).toMatchObject({ phase: 'applying' });
				const downloads = feed.hits.length;
				await app.eval('leave = true, host.update.available.downloadAndInstall(), 0');
				await until('0.2.0 to run', () => Promise.race([app.eval<string>('host.app.getVersion()').catch(() => ''), Bun.sleep(1000)]).then((v) => v === '0.2.0'));
				expect(feed.hits).toHaveLength(downloads);
				expect(await app.eval('host.update.status()')).toEqual({ progress: null, staged: null, failure: null });
				expect(digest(kind.target)).toBe(digest(kind.built('b')));
			} finally {
				await app.close();
			}
		});

		test('in a directory this user cannot write to: not_writable, nothing downloaded or moved, the app still up', async () => {
			rmSync(dataDir, { recursive: true, force: true });
			const before = digest(kind.system);
			feed = serve('feed-b');
			const app = await launch({ app: kind.system, env: appImageEnv });
			try {
				await app.waitFor('#counter');
				const call = (op: string) => app.eval<{ status: number; body: any }>(`fetch('/__desktop/update/${op}', { method: 'POST' }).then(async (r) => ({ status: r.status, body: await r.json() }))`);
				expect((await call('check')).body.version).toBe('0.2.0');
				const { status, body } = await call('install');
				expect(status).toBe(500);
				expect(body.code).toBe('not_writable');
				expect(body.message).toContain('/opt');
				expect(await app.eval('1 + 1')).toBe(2);
			} finally {
				await app.close();
			}
			expect(digest(kind.system)).toBe(before);
			expect(existsSync(`${kind.system}.kitop-old`)).toBe(false);
			expect(state()).toBeNull();
			expect(feed.hits.some((h) => h.endsWith('.tar.zst') || h.endsWith('.sdpatch'))).toBe(false);
		});
	});
}
