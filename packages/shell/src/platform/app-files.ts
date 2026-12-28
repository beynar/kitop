// Small files in the app's own directories (the store, the window state), from page or server code.
// Server code reads and writes them; a page asks the app's server process over the `events` bus,
// so there is one owner and every window sees the same file. In a plain browser tab (no native
// layer): localStorage.
import { appDirs, callPlatform, onPlatform, platformReady } from './bus';
import { onScreenNow } from './on-screen';

// `userData` only: this app's own directory. The OS app-data root is shared with every other app.
export type AppDir = 'userData';

const CHANNEL = { request: 'appfile:request', reply: 'appfile:reply', saves: 'appfile:saves', flush: 'appfile:flush', flushed: 'appfile:flushed' } as const;
const FLUSH_MS = 300; // the quit waits no longer for pages: one may be gone, or stuck
type Request = { op: 'read' | 'write' | 'place' | 'forget'; dir: AppDir; name: string; text?: string; since?: number; nonce: string };
/** `at`: when the server looked (see `forget`). */
type Answer = { text: string | null; at: number };
type Reply = ({ nonce: string; ok: true } & Answer) | { nonce: string; ok: false; error: string };

const isPage = typeof window !== 'undefined' && typeof document !== 'undefined';
const validName = (name: string) => /^[A-Za-z0-9._-]+$/.test(name);

// What a page may ask the server for: what the framework's page code uses. The folder also holds
// what pages have no business with: on Linux the web permissions it reads back at every request,
// so a script in a page with events.emit could grant itself the camera. Server code isn't limited.
const pageMayUse = (op: Request['op'], name: unknown) =>
	typeof name === 'string' &&
	((op !== 'forget' && (name === 'kitop-store.json' || name === 'window-state.json')) || /^tabs-[A-Za-z0-9._-]+\.json$/.test(name) ||
		(op === 'read' && name === 'kitop-store.json.bak') || (op === 'write' && name === 'kitop-store.json.corrupt'));

/** The file <WindowTabs> saves its tabs in: the main window's, or that of a window opened again at the next
 *  launch. Two labels never share one: what a name can't have is replaced, and some disks don't tell a
 *  capital from a small letter, so a digest of the whole label (FNV-1a, 64 bits) ends it. */
export function tabsFile(label?: string): string {
	if (label === undefined) return 'tabs-app.json';
	let digest = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(label)) digest = BigInt.asUintN(64, (digest ^ BigInt(byte)) * 0x100000001b3n);
	return `tabs-app.${label.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}-${digest.toString(16)}.json`;
}

async function filePath(dir: AppDir, name: string): Promise<string> {
	if (!validName(name)) throw new Error(`app file: invalid name ${name}`);
	let path = appDirs.get(dir);
	if (!path) appDirs.set(dir, (path = await callPlatform<string>('app', 'getPath', { name: dir })));
	return `${path}/${name}`;
}

/** So the rename itself survives a power cut. Windows can't open a directory for this, and doesn't need it. */
function syncDir(fs: typeof import('node:fs'), path: string) {
	if (process.platform === 'win32') return;
	const fd = fs.openSync(path.slice(0, path.lastIndexOf('/')) || '/', 'r');
	try {
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/** Server code. All or nothing, and on the disk once this returns: a crash, a power cut or a full disk
 *  leaves the previous file whole. */
export function replaceFile(path: string, text: string): void {
	// Through the process: this module is in pages too, which never come here.
	const fs = process.getBuiltinModule('node:fs');
	const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
	try {
		const fd = fs.openSync(temp, 'w');
		try {
			// A full disk can take part of it and say so only in the count.
			const bytes = new TextEncoder().encode(text);
			for (let at = 0; at < bytes.length; ) at += fs.writeSync(fd, bytes, at);
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		// What was there stays as .bak: a file that went bad some other way can still be recovered.
		if (fs.existsSync(path)) {
			fs.rmSync(`${path}.bak`, { force: true });
			fs.linkSync(path, `${path}.bak`);
		}
		fs.renameSync(temp, path);
		syncDir(fs, path);
	} catch (err) {
		fs.rmSync(temp, { force: true });
		throw err;
	}
}

// When the tabs of a window ('' for all of them) were last forgotten, the last moment given, and what else is
// forgotten with them all. In globalThis: the app's server bundle has its own copy of this module.
type Moments = { last: number; forgotten: Map<string, number>; also: Set<() => void> };
const moments = (): Moments => ((globalThis as { __sdTabsForgotten?: Moments }).__sdTabsForgotten ??= { last: 0, forgotten: new Map(), also: new Set() });
/** Later than the one before, and than any given before the server started again. */
const moment = () => (moments().last = Math.max(moments().last + 1, Date.now()));
const forgottenSince = (name: string, at: number) => ['', name].some((of) => (moments().forgotten.get(of) ?? 0) > at);

/** Server code: `forgetTabs` does this too. */
export const onForgetTabs = (fn: () => void) => void moments().also.add(fn);

/** Server code. The tabs saved in `name`, or by every window: deleted, with the copy kept beside. A page still
 *  has them, and saves once more as it closes: what was read before now is no longer written.
 *  `since`: a page asks, that read them then. If they were forgotten meanwhile, it's no longer for it to save:
 *  its moment stays that one. Else the moment it saves from. */
async function forget(name?: string, since = Infinity): Promise<number> {
	const path = await filePath('userData', name ?? tabsFile());
	const fs = process.getBuiltinModule('node:fs');
	const dir = path.slice(0, path.lastIndexOf('/'));
	// Nothing waits from here on: no read or write comes in between.
	if (name && forgottenSince(name, since)) return since;
	moments().forgotten.set(name ?? '', moment());
	if (!name) for (const also of moments().also) also();
	const files = fs.existsSync(dir) ? fs.readdirSync(dir) : [];
	const gone = files.filter((file) => (name ? file === name || file.startsWith(`${name}.`) : file.startsWith('tabs-app.')));
	for (const file of gone) fs.rmSync(`${dir}/${file}`, { force: true });
	if (gone.length) syncDir(fs, path);
	return moment();
}

/** Forgets the tabs `<WindowTabs>` saved, for the user who signs out: none is back at the next launch, which opens
 *  on `/`, nor any other window open now. The tabs on screen stay, and aren't saved again until <WindowTabs> is
 *  made again. */
export async function forgetTabs(): Promise<void> {
	if (platformReady()) await forget(); // not in the desktop app: a website has none
}

/** `since`: a tabs file's text comes from what was read then. */
async function local(op: 'read' | 'write', dir: AppDir, name: string, text?: string, since = Infinity): Promise<string | null> {
	const path = await filePath(dir, name);
	if (op === 'write') {
		if (!forgottenSince(name, since)) replaceFile(path, text ?? '');
		return null;
	}
	const file = Bun.file(path);
	return (await file.exists()) ? file.text() : null;
}

// The write of each file the server hasn't answered yet. A newer one takes its place: asked again after
// it, the older one would come back over it.
const writing = new Map<string, (by: Promise<Answer>) => void>();

function viaServer(op: Request['op'], dir: AppDir, name: string, text?: string, since?: number): Promise<Answer> {
	const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
	const request: Request = { op, dir, name, text, since, nonce };
	const older = op === 'write' ? writing.get(name) : undefined;
	const answer = new Promise<Answer>((resolve, reject) => {
		let resend: ReturnType<typeof setInterval>;
		const replaced = (by: Promise<Answer>) => (done(), resolve(by));
		const done = () => {
			clearInterval(resend);
			clearTimeout(timer);
			off();
			if (writing.get(name) === replaced) writing.delete(name);
		};
		if (op === 'write') writing.set(name, replaced);
		const off = onPlatform<{ channel: string; data: Reply }>('message', (m) => {
			if (m?.channel !== CHANNEL.reply || m.data?.nonce !== nonce) return;
			done();
			m.data.ok ? resolve(m.data) : reject(new Error(m.data.error));
		});
		// Refused here, it won't change: at once, naming the rule to add, and not as a server that doesn't answer.
		const send = () => void callPlatform('events', 'emit', { channel: CHANNEL.request, data: request }).catch((e) => {
			if (e?.code !== 'denied') return;
			done();
			reject(e);
		});
		// The server may still be connecting (vite dev): ask again until it answers.
		resend = setInterval(send, 500);
		const timer = setTimeout(() => (done(), reject(new Error(`app file ${name}: no answer from the app server`))), 10_000);
		send();
	});
	older?.(answer);
	return answer;
}

async function run(op: 'read' | 'write', dir: AppDir, name: string, text?: string): Promise<string | null> {
	if (!isPage) return local(op, dir, name, text);
	if (!platformReady()) return inBrowser(op, dir, name, text);
	return (await viaServer(op, dir, name, text)).text;
}

function inBrowser(op: 'read' | 'write' | 'forget', dir: AppDir, name: string, text?: string): string | null {
	const key = `kitop:${dir}/${name}`;
	if (op === 'read') return localStorage.getItem(key);
	op === 'write' ? localStorage.setItem(key, text ?? '') : localStorage.removeItem(key);
	return null;
}

/** Where a window can go back to (on-screen.ts). A page asks the server, which may look at the screens: an
 *  app's `bridge.allow` rarely has them. */
export async function placeOnScreen<T extends { x: number; y: number; width: number; height: number }>(bounds: T): Promise<T> {
	if (!isPage) return { ...bounds, ...(await onScreenNow(bounds)) };
	if (!platformReady()) return bounds;
	const answer = await viaServer('place', 'userData', 'window-state.json', JSON.stringify(bounds)).catch(() => null);
	return answer?.text ? JSON.parse(answer.text) : bounds;
}

export const readAppFile = (dir: AppDir, name: string) => run('read', dir, name);
export const writeAppFile = (dir: AppDir, name: string, text: string) => run('write', dir, name, text).then(() => undefined);

export interface SavedTabs {
	/** As they were saved: null when there are none. */
	readonly text: string | null;
	/** Unless they were forgotten since these were read. */
	save(text: string): Promise<void>;
	/** These may be another user's: deleted, and what the page that had them still saves isn't written. */
	forget(): Promise<void>;
}

/** Page code: the tabs saved in `name`. */
export async function savedTabs(name: string): Promise<SavedTabs> {
	if (!platformReady())
		return {
			text: inBrowser('read', 'userData', name),
			save: async (text) => void inBrowser('write', 'userData', name, text),
			forget: async () => void inBrowser('forget', 'userData', name),
		};
	let { text, at } = await viaServer('read', 'userData', name);
	return {
		text,
		save: async (text) => void (await viaServer('write', 'userData', name, text, at)),
		forget: async () => void ({ at } = await viaServer('forget', 'userData', name, undefined, at)),
	};
}

/** Page code that saves its tabs in `name` a moment after they change: `flush` sends what still waits, and
 *  ends once it's written. The app asks for it before it quits, until the returned function is called. */
export function onSaveBeforeQuit(name: string, flush: () => Promise<void> | undefined): () => void {
	if (!platformReady()) return () => {};
	const tell = (channel: string, data: object) => void callPlatform('events', 'emit', { channel, data }).catch(() => {});
	const off = onPlatform<{ channel: string; data: { nonce: string; files: string[] } }>('message', async (m) => {
		if (m?.channel !== CHANNEL.flush || !m.data.files.includes(name)) return;
		await flush();
		tell(CHANNEL.flushed, { nonce: m.data.nonce, name });
	});
	const saves = (on: boolean) => tell(CHANNEL.saves, { name, on });
	const gone = () => saves(false);
	const back = (e: PageTransitionEvent) => e.persisted && saves(true);
	saves(true);
	addEventListener('pagehide', gone);
	addEventListener('pageshow', back);
	return () => {
		off();
		removeEventListener('pagehide', gone);
		removeEventListener('pageshow', back);
		gone();
	};
}

/** Has the pages save what they were about to, and waits for those: `files`, one for each. */
async function savePages(files: Iterable<string>): Promise<void> {
	const left = new Set(files);
	if (!left.size) return;
	const nonce = crypto.randomUUID();
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = setTimeout(resolve, FLUSH_MS);
	const off = onPlatform<{ channel: string; data: { nonce: string; name: string } }>('message', (m) => {
		if (m?.channel === CHANNEL.flushed && m.data?.nonce === nonce && left.delete(m.data.name) && !left.size) resolve();
	});
	callPlatform('events', 'emit', { channel: CHANNEL.flush, data: { nonce, files: [...left] } }).catch(resolve);
	await promise;
	clearTimeout(timer);
	off();
}

/** Server side: answer the pages (installed once with the server runtime). */
export function serveAppFiles(): void {
	type Globals = { __sdAppFiles?: boolean };
	if ((globalThis as Globals).__sdAppFiles) return;
	(globalThis as Globals).__sdAppFiles = true;
	const saving = new Set<string>(); // the files of the pages that save their tabs
	// The last window closed by the user: only the main one's tabs come back. The page of another is still
	// there while the app quits, and would write its file again (restore-windows.ts deletes it).
	let lastClosed = false;
	const over = (name: string) => lastClosed && name.startsWith('tabs-') && name !== tabsFile();
	void import('./app-lifecycle').then(({ appLifecycle }) =>
		appLifecycle.onBeforeQuit(({ reason }) => {
			lastClosed = reason === 'lastWindowClosed';
			return savePages([...saving].filter((name) => !over(name)));
		}),
	);
	onPlatform<{ channel: string; data: { name: string; on: boolean } }>('message', (m) => {
		if (m?.channel !== CHANNEL.saves || typeof m.data?.name !== 'string') return;
		m.data.on ? saving.add(m.data.name) : saving.delete(m.data.name);
	});
	const answer = async (r: Request) => {
		let reply: Reply;
		try {
			if ((r.op !== 'read' && r.op !== 'write' && r.op !== 'place' && r.op !== 'forget') || r.dir !== 'userData') throw new Error('invalid request');
			if (!pageMayUse(r.op, r.name)) throw new Error(`app file ${r.name}: not one a page can ${r.op}. Do it in server code`);
			let text: string | null = null;
			// Before it looks: what's forgotten meanwhile isn't written again.
			const at = r.op === 'forget' ? await forget(r.name, r.since) : moment();
			if (r.op === 'place') text = JSON.stringify(await onScreenNow(JSON.parse(r.text ?? '')));
			else if (r.op === 'read' || (r.op === 'write' && !over(r.name))) text = await local(r.op, r.dir, r.name, r.text, r.since);
			reply = { nonce: r.nonce, ok: true, text, at };
		} catch (err) {
			reply = { nonce: r.nonce, ok: false, error: (err as Error).message };
		}
		void callPlatform('events', 'emit', { channel: CHANNEL.reply, data: reply }).catch(() => {});
	};
	// One after the other, as they were asked: a page's last save, then what the next one reads.
	let answered: Promise<void> = Promise.resolve();
	onPlatform<{ channel: string; data: Request }>('message', (m) => {
		if (m?.channel !== CHANNEL.request || typeof m.data?.nonce !== 'string') return;
		if (m.data.op === 'place') void answer(m.data); // no file
		else answered = answered.then(() => answer(m.data));
	});
}
