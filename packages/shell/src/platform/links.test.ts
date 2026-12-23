import { afterEach, beforeEach, expect, test } from 'bun:test';
import { claimLink, deliverPlatformEvent, linksRead, mockPlatform, observeLinks, oncePlatform, onPlatform, setLinkHistory } from './bus';

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));
const link = (url: string, seq?: number) => deliverPlatformEvent('openUrls', { urls: [url], ...(seq && { seq }) });
type Links = { urls: string[] };
function history() {
	let urls: string[] = [];
	observeLinks((all) => (urls = all))();
	return urls;
}

// The native side of the page's bridge, and a page of its own for each test.
const native: unknown[] = [];
const page = globalThis as { __shell?: object };
beforeEach(() => {
	mockPlatform();
	native.length = 0;
	page.__shell = { heard: (seq: number) => native.push(seq), expect: (...of: string[]) => native.push(of) };
	const links = (globalThis as Record<symbol, any>)[Symbol.for('kitop.bus')].links;
	Object.assign(links, { waiting: [], past: [], draining: false });
	links.claims.clear();
	links.observers.clear();
});
afterEach(() => void delete page.__shell);

test('a link that comes before any listener waits for the first ones, which hear it once', async () => {
	link('app://start', 1);
	expect(native).toEqual([]);

	const first: Links[] = [], together: Links[] = [], late: Links[] = [];
	onPlatform('openUrls', () => { throw new Error('a listener that throws'); })();
	const offs = [onPlatform<Links>('openUrls', (e) => first.push(e)), onPlatform<Links>('openUrls', (e) => together.push(e))];
	expect(first).toEqual([]);
	await tick();
	expect([first, together]).toEqual([[{ urls: ['app://start'] }], [{ urls: ['app://start'] }]]);
	expect(native).toEqual([1]);
	offs.push(onPlatform<Links>('openUrls', (e) => late.push(e)));
	await tick();
	expect(late).toEqual([]);

	link('app://next', 2);
	expect([first.length, together.length, late.length]).toEqual([2, 2, 1]);
	expect(native).toEqual([1, 2]);
	for (const off of offs) off();
});

test('links stay in order, and none is dropped', async () => {
	for (let i = 0; i < 150; i++) link(`app://${i}`, i + 1);
	const all: string[] = [];
	const off = onPlatform<Links>('openUrls', ({ urls }) => all.push(...urls));
	link('app://150', 151); // before the ones that wait were given
	expect(all).toEqual([]);
	await tick();
	expect(all).toEqual(Array.from({ length: 151 }, (_, i) => `app://${i}`));
	expect(native.length).toBe(151);
	expect(history()).toEqual(all.slice(-100)); // the history has a limit
	off();
});

test('once() takes one of them, and leaves the others', async () => {
	link('app://a');
	link('app://b');
	const once: Links[] = [], rest: Links[] = [];
	oncePlatform<Links>('openUrls', (e) => once.push(e));
	await tick();
	const off = onPlatform<Links>('openUrls', (e) => rest.push(e));
	await tick();
	expect([once, rest]).toEqual([[{ urls: ['app://a'] }], [{ urls: ['app://b'] }]]);
	off();
});

test('a listener added by another hears the next link only; each has its own array', () => {
	const inner: Links[] = [], second: Links[] = [];
	const offs = [
		onPlatform<Links>('openUrls', ({ urls }) => { urls.length = 0; offs.push(onPlatform<Links>('openUrls', (e) => inner.push(e))); }),
		onPlatform<Links>('openUrls', (e) => second.push(e)),
	];
	link('app://a');
	expect([inner, second]).toEqual([[], [{ urls: ['app://a'] }]]);
	expect(history()).toEqual(['app://a']);
	for (const off of offs) off();
});

test("a sign-in's link is for who waits for it: no listener, no history, and the others of the batch go on", async () => {
	const taken: string[] = [];
	const off = claimLink('mine', 'app:/cb', (url) => url.includes('state=mine') && !!taken.push(url));
	expect(native).toEqual([['mine', 'app:/cb']]);
	deliverPlatformEvent('openUrls', { urls: ['app://note', 'app:/cb?state=mine'], seq: 7 });
	link('app:/cb?state=mine', 8);
	expect(taken).toEqual(['app:/cb?state=mine', 'app:/cb?state=mine']);
	const heard: Links[] = [];
	const stop = onPlatform<Links>('openUrls', (e) => heard.push(e));
	await tick();
	expect(heard).toEqual([{ urls: ['app://note'] }]);
	expect(history()).toEqual(['app://note']);
	off();
	expect(native).toEqual([['mine', 'app:/cb'], 8, 7, ['mine']]);
	stop();
});

test('reading host.deepLink.urls hears the links in it, not the next ones, and leaves them to the first listener', async () => {
	let seen: string[] = [];
	observeLinks((urls) => {
		seen = urls;
		if (urls.at(-1) === 'app://c') linksRead(); // read as soon as it changes
	});
	linksRead(); // nothing yet
	link('app://a', 1);
	expect(native).toEqual([]);
	linksRead();
	linksRead();
	link('app://b', 2);
	expect(native).toEqual([1]);
	link('app://c', 3);
	expect(native).toEqual([1, 2, 3]);
	const heard: string[] = [];
	const off = onPlatform<Links>('openUrls', ({ urls }) => heard.push(...urls));
	await tick();
	expect(heard).toEqual(seen);
	expect(native).toEqual([1, 2, 3]);
	off();
});

test('reading them hears no more than what it gives', () => {
	link('app://0', 1);
	deliverPlatformEvent('openUrls', { urls: Array.from({ length: 60 }, (_, i) => `app://first/${i}`), seq: 2 });
	deliverPlatformEvent('openUrls', { urls: Array.from({ length: 60 }, (_, i) => `app://second/${i}`), seq: 3 });
	linksRead();
	expect(history()).toEqual(Array.from({ length: 60 }, (_, i) => `app://second/${i}`));
	expect(native).toEqual([3]);
});

test('what the app forgets stays forgotten', () => {
	link('app://a');
	link('app://b');
	setLinkHistory(['app://b']);
	link('app://c');
	expect(history()).toEqual(['app://b', 'app://c']);
});

test("a sign-in's link that comes too late is for nobody", async () => {
	const taken: string[] = [], heard: Links[] = [];
	const stop = onPlatform<Links>('openUrls', (e) => heard.push(e));
	const off = claimLink('mine', 'app:/cb', (url) => !!taken.push(url));
	const answer = () => deliverPlatformEvent('openUrls', { urls: ['app:/cb?code=1&state=mine'], signIn: true });
	answer();
	off();
	answer();
	await tick();
	expect([taken.length, heard, history()]).toEqual([1, [], []]);
	stop();
});

test('a page that is kept and shown again leaves the next one what it had not heard, and says again what it expects', async () => {
	const of = globalThis as { document?: object; addEventListener: unknown };
	const { addEventListener } = of, on: Record<string, (e: { persisted: boolean }) => void> = {};
	of.document = {};
	of.addEventListener = (name: string, cb: (typeof on)[string]) => (on[name] = cb);
	(globalThis as Record<symbol, any>)[Symbol.for('kitop.bus')].links.kept = false;
	try {
		link('app://read', 1);
		linksRead();
		link('app://unheard', 2);
		const off = claimLink('mine', 'app:/cb', () => false);
		let shown: string[] = [];
		const forget = observeLinks((urls) => (shown = urls));
		expect(shown).toEqual(['app://read', 'app://unheard']);
		on.pagehide!({ persisted: true });
		expect(shown).toEqual(['app://read']);
		forget();
		on.pageshow!({ persisted: false });
		expect(native).toEqual([1, ['mine', 'app:/cb']]);
		on.pageshow!({ persisted: true });
		expect(native).toEqual([1, ['mine', 'app:/cb'], ['mine', 'app:/cb']]);
		const heard: Links[] = [];
		const stop = onPlatform<Links>('openUrls', (e) => heard.push(e));
		await tick();
		expect(heard).toEqual([{ urls: ['app://read'] }]);
		stop();
		off();
	} finally {
		delete of.document;
		of.addEventListener = addEventListener;
	}
});

test('other events are not kept', async () => {
	deliverPlatformEvent('openFiles', { paths: ['/a'] });
	const files: unknown[] = [];
	onPlatform('openFiles', (e) => files.push(e))();
	await tick();
	expect(files).toEqual([]);
});
