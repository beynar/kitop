/**
 * Transport for the brokered platform API (ported from the GPUI build).
 *
 * A JSON request `{id, service, op, args}` reaches the native dispatcher
 * (libshell, main thread) through one of two transports:
 *   page   — window.__shell, an origin-checked WKScriptMessageHandler bridge
 *            (no hop through Bun); bound automatically when present
 *   Worker — shell_platform_call over bun:ffi; bound by the shell runtime
 * Both answer asynchronously: platformCall returns {pending:true} and the reply
 * arrives as a `platformResult` event {id, ok, value|error}. Native platform
 * events arrive through the same sink. A transport may also reply synchronously
 * ({ok,...}) — mocks and tests do.
 */

export type PlatformErrorCode =
	| 'invalid_args'
	| 'unknown'
	| 'unsupported'
	| 'unavailable'
	| 'denied'
	| 'undeclared' // a permission used without its desktop.config `permissions` entry
	| 'internal'
	// Of `host.update`: a call that rejects, and an update that failed once the app had quit.
	| import('../updater/errors.ts').UpdateErrorCode
	| import('../updater/events.ts').UpdateFailureCode;

export class NativeApiError extends Error {
	readonly code: PlatformErrorCode;
	constructor(code: string, message: string) {
		super(message);
		this.name = 'NativeApiError';
		this.code = code as PlatformErrorCode;
	}
}

interface PlatformCapable {
	platformCall(request: string): string;
}

// One bus per process, whatever the number of module copies: Vite inlines this
// package into the app's server bundle (it ships .svelte files) while the shell
// runtime imports it directly, and both must share the transport + pending calls.
type LinkClaim = { take: (url: string) => boolean; announce: () => void };
/** `seq`: until it's heard. The next page gets it if this one leaves first. */
type Links = { urls: string[]; seq?: number };

interface BusState {
	backend: PlatformCapable | null;
	nextCallId: number;
	allowlist: ReadonlySet<string> | null;
	pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
	listeners: Map<string, Set<(data: unknown) => void>>;
	anyListeners: Set<(event: string, data: unknown) => void>;
	readyCallbacks: (() => void)[];
	channels: Map<number, Channel<unknown>>;
	nextChannelId: number;
	watched: Set<string>;
	/** The app's folders, once asked for: on Linux and Windows its last writes come after the native run loop
	 *  has stopped, when nothing answers a platform call any more. */
	dirs: Map<string, string>;
	links: {
		waiting: Links[];
		past: Links[];
		draining: boolean;
		kept: boolean;
		claims: Set<LinkClaim>;
		observers: Set<(history: string[]) => void>;
	};
}
type Shared = Record<symbol, BusState | undefined>;
const S: BusState = (globalThis as Shared)[Symbol.for('kitop.bus')] ?? ((globalThis as Shared)[Symbol.for('kitop.bus')] = {
	backend: null,
	nextCallId: 1,
	allowlist: null,
	pending: new Map(),
	listeners: new Map(),
	anyListeners: new Set(),
	readyCallbacks: [],
	channels: new Map(),
	nextChannelId: 1,
	watched: new Set(),
	dirs: new Map(),
	links: { waiting: [], past: [], draining: false, kept: false, claims: new Set(), observers: new Set() },
});
/** Op S.allowlist from initPlatform's opts — null means everything passes. */
const { pending, listeners, anyListeners, readyCallbacks } = S;

export interface PlatformInitOptions {
	/**
	 * Ops the renderer is allowed to invoke — `'service.op'` entries or
	 * `'service.*'` wildcards. Empty/absent means no restriction. Denied
	 * calls reject with NativeApiError('denied') without hitting the wire.
	 */
	allow?: string[];
}

function applyInitOptions(opts?: PlatformInitOptions) {
	S.allowlist = opts?.allow?.length ? new Set(opts.allow) : null;
}

export const appDirs = S.dirs;

/** Re-bind side effects shared by initPlatform/initPlatformForTests:
 * in-flight pendings can never resolve against the new backend — reject
 * them; channels and folders belong to the old transport — drop them. Event listeners
 * are logical subscriptions and deliberately survive a re-bind. */
function resetForRebind() {
	appDirs.clear();
	for (const { reject } of pending.values()) {
		reject(new NativeApiError('unavailable', 'platform layer re-bound while the call was in flight'));
	}
	pending.clear();
	channels.clear();
}

/** Bind the platform layer to a transport. The shell does this for you. */
export function initPlatform(r: PlatformCapable, opts?: PlatformInitOptions) {
	resetForRebind();
	S.backend = r;
	applyInitOptions(opts);
	for (const cb of readyCallbacks.splice(0)) cb();
}

/** Feed a native event (or a `platformResult`) into the bus. Transports call this. */
export function deliverPlatformEvent(name: string, data: unknown) {
	handlePlatformEvent(name, data);
}

/**
 * Run cb once a backend is bound — deferred to a microtask if one already is.
 * Lets dependent modules self-initialize without the app sequencing them.
 */
export function onPlatformReady(cb: () => void): void {
	if (S.backend) queueMicrotask(cb);
	else readyCallbacks.push(cb);
}

/** Test seam: inject a fake transport without a renderer. */
export function initPlatformForTests(call: PlatformCapable, opts?: PlatformInitOptions) {
	resetForRebind();
	S.backend = call;
	applyInitOptions(opts);
	// Symmetric with initPlatform — a bound mock is still "ready" (browser
	// previews and stores auto-init depend on it).
	for (const cb of readyCallbacks.splice(0)) cb();
}

export function platformReady(): boolean {
	return S.backend !== null;
}

/** The system asks for less motion, as the page's engine reports it. */
export function reducesMotion(): boolean {
	return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Calls back when the page's engine sees an accessibility preference change: no native event
 *  says so on any system, but the engine follows them for CSS. */
export function onAccessibilityMedia(changed: () => void): () => void {
	if (typeof matchMedia !== 'function') return () => {};
	const queries = ['(prefers-reduced-motion: reduce)', '(prefers-contrast: more)', '(forced-colors: active)', '(prefers-reduced-transparency: reduce)'].map((q) => matchMedia(q));
	for (const q of queries) q.addEventListener('change', changed);
	return () => queries.forEach((q) => q.removeEventListener('change', changed));
}

function handlePlatformEvent(eventType: string, data: unknown) {
	const name = eventType.startsWith('platform:') ? eventType.slice(9) : eventType;
	if (name === 'channelMessage') {
		const msg = data as { channel?: string | number; value?: unknown };
		const raw = msg?.channel;
		// '{channel: "__channel__:<id>" | "<id>" | <id>, value}' — the
		// '__channel__:' prefix is what Channel.toJSON() emits.
		const id =
			typeof raw === 'number'
				? raw
				: Number(String(raw ?? '').replace(/^__channel__:/, ''));
		if (Number.isFinite(id)) channels.get(id)?.onmessage(msg?.value);
		return;
	}
	if (name === 'platformResult') {
		const result = data as {
			id: number;
			ok: boolean;
			value?: unknown;
			error?: { code: string; message: string };
		};
		const entry = pending.get(result.id);
		if (!entry) return;
		pending.delete(result.id);
		if (result.ok) entry.resolve(result.value);
		else entry.reject(new NativeApiError(result.error?.code ?? 'internal', result.error?.message ?? 'platform call failed'));
		return;
	}
	dispatchLocal(name, data);
}

/** Deliver `data` to `event`'s subscribers + the any-listeners — the shared
 *  tail of handlePlatformEvent, also used by emitTo's local dispatch.
 *  Each callback is isolated — a throwing listener must not abort the
 *  remaining subscribers for this event (or starve anyListeners). */
function dispatchLocal(name: string, data: unknown) {
	if (name === LINKS) return receiveLinks(data as Links & { signIn?: boolean });
	for (const cb of listeners.get(name) ?? []) isolated(() => cb(data));
	for (const cb of anyListeners) isolated(() => cb(name, data));
}

function isolated(run: () => void) {
	try {
		run();
	} catch {
		/* listener errors stay listener-local */
	}
}

/** Where a watched setter announces itself, to every context (see watchPlatformOp). */
export const STATE_CHANNEL = 'desktop:state';

/** Once `service.op` succeeds, in any context, STATE_CHANNEL says so to all of them: the stores
 *  mirror native state, which a page, another window or the server can change. */
export function watchPlatformOp(key: string) {
	S.watched.add(key);
}

const deniedOnce = new Set<string>();

export function callPlatform<T = unknown>(service: string, op: string, args: Record<string, unknown> = {}): Promise<T> {
	const key = `${service}.${op}`;
	const result = sendPlatform<T>(service, op, args).catch((error) => {
		// Reactive state swallows its errors: said once, or a closed bridge looks like a blank value.
		if (error?.code === 'denied' && String(error.message).includes('bridge.allow') && !deniedOnce.has(key)) {
			deniedOnce.add(key);
			console.warn(`[kitop] ${error.message}`);
		}
		throw error;
	});
	if (S.watched.has(key)) void result.then(() => sendPlatform('events', 'emit', { channel: STATE_CHANNEL, data: { op: key } })).catch(() => {});
	return result;
}

function sendPlatform<T = unknown>(service: string, op: string, args: Record<string, unknown>): Promise<T> {
	if (!S.backend) {
		return Promise.reject(
			new NativeApiError('unavailable', 'platform layer is not initialized — call initPlatform(renderer)'),
		);
	}
	if (S.allowlist && !S.allowlist.has(`${service}.${op}`) && !S.allowlist.has(`${service}.*`)) {
		return Promise.reject(
			new NativeApiError('denied', `${service}.${op} is not in platform.allow`),
		);
	}
	const id = S.nextCallId++;
	let raw: {
		ok?: boolean;
		pending?: boolean;
		value?: unknown;
		error?: { code: string; message: string };
	} | null;
	try {
		raw = JSON.parse(S.backend.platformCall(JSON.stringify({ id, service, op, args })));
	} catch (error) {
		return Promise.reject(new NativeApiError('internal', `platformCall transport failed: ${error}`));
	}
	// A malformed transport reply must reject, not throw synchronously —
	// callers are promised a Promise<T> contract.
	if (typeof raw !== 'object' || raw === null) {
		return Promise.reject(new NativeApiError('internal', `platformCall malformed reply: ${JSON.stringify(raw)}`));
	}
	if ('pending' in raw && raw.pending) {
		return new Promise<T>((resolve, reject) => {
			pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
		});
	}
	if (raw.ok) return Promise.resolve(raw.value as T);
	return Promise.reject(
		new NativeApiError(raw.error?.code ?? 'internal', raw.error?.message ?? 'platform call failed'),
	);
}

/** Subscribe to a platform event. Returns an unsubscribe function. */
export function onPlatform<T = unknown>(event: string, cb: (data: T) => void): () => void {
	const off = subscribe(event, cb);
	if (event === LINKS && S.links.waiting.length && !S.links.draining) {
		// In a microtask: the caller has its unsubscribe function, and the listeners added with it are there.
		S.links.draining = true;
		queueMicrotask(() => {
			S.links.draining = false;
			drainLinks();
		});
	}
	return off;
}

// ── links ───────────────────────────────────────────────────────────
// `openUrls` isn't like the other events. A link can start the app, so it comes while the page loads, before a
// component listens: it waits for the first listener. The native side gives each one to a single page, and keeps
// it until that page says it was heard: if the page goes away first, the next one gets it.

const LINKS = 'openUrls';
const nativeLinks = () => (globalThis as { __shell?: { heard?(seq: number): void; expect?(state: string, redirect?: string): void } }).__shell;

function heard(links: Links) {
	const { seq } = links;
	links.seq = undefined;
	if (seq !== undefined) nativeLinks()?.heard?.(seq);
}

/** `signIn`: the native side gave it to this page only, for a sign-in. One that's over by now has no use for it,
 *  and nobody else should see its code. */
function receiveLinks({ urls: all, seq, signIn }: Links & { signIn?: boolean }) {
	const urls = all.filter((url) => ![...S.links.claims].some((claim) => claim.take(url)));
	const links = { urls: signIn ? [] : urls, seq };
	if (!links.urls.length) return heard(links);
	watchPageCache();
	S.links.waiting.push(links);
	S.links.past.push(links);
	// Those that came together go together: they're heard together too.
	while (S.links.past.length > 1 && linkHistory().length > 100) S.links.past.shift();
	tellHistory();
	for (const cb of anyListeners) isolated(() => cb(LINKS, { urls: [...urls] }));
	if (!S.links.draining) drainLinks(); // or they'd come before those that wait
}

function drainLinks() {
	for (;;) {
		const to = [...(listeners.get(LINKS) ?? [])];
		const next = to.length ? S.links.waiting.shift() : undefined;
		if (!next) return;
		for (const cb of to) if (listeners.get(LINKS)?.has(cb)) isolated(() => cb({ urls: [...next.urls] }));
		heard(next);
	}
}

const linkHistory = () => S.links.past.flatMap(({ urls }) => urls);
function tellHistory() {
	for (const cb of S.links.observers) isolated(() => cb(linkHistory()));
}

/** The engine can keep a page the user leaves, and show it again as it was. Meanwhile the next page was given
 *  the links this one hadn't heard, and the native side forgot what this one expects. */
function watchPageCache() {
	if (S.links.kept || typeof document === 'undefined') return;
	S.links.kept = true;
	addEventListener('pagehide', () => {
		S.links.waiting = S.links.waiting.filter(({ seq }) => seq === undefined);
		S.links.past = S.links.past.filter(({ seq }) => seq === undefined);
		tellHistory();
	});
	onPageRestored(() => {
		for (const claim of S.links.claims) claim.announce();
	});
}

/** The engine kept this page when the user left it, and shows it again as it was. The native side took it for
 *  gone, and forgot what it had asked for. */
export function onPageRestored(cb: () => void): () => void {
	if (typeof document === 'undefined') return () => {};
	const shown = (event: Event) => {
		// Typed as an Event where an app's server is compiled: Bun's types come first there.
		if ((event as PageTransitionEvent).persisted) cb();
	};
	addEventListener('pageshow', shown);
	return () => removeEventListener('pageshow', shown);
}

/** The links this page received, the most recent, for `host.deepLink`: now, and each time they change. */
export function observeLinks(cb: (history: string[]) => void): () => void {
	S.links.observers.add(cb);
	cb(linkHistory());
	return () => void S.links.observers.delete(cb);
}

/** The app sets `host.deepLink.urls`, to forget some of them. */
export function setLinkHistory(urls: string[]) {
	S.links.past = urls.map((url) => ({ urls: [url] }));
}

/** The app reads `host.deepLink.urls`: it's a way to hear the links in it, and the next page isn't given them
 *  again. Those that come later aren't read yet. */
export function linksRead() {
	for (const links of S.links.past) heard(links);
}

/** The link that ends a sign-in is for the page that started it, in whatever window, and for no listener:
 *  the one to `redirect` with its `state`. `take` says that it took it. */
export function claimLink(state: string, redirect: string, take: (url: string) => boolean): () => void {
	const claim: LinkClaim = { take, announce: () => expectLink(state, redirect) };
	watchPageCache();
	S.links.claims.add(claim);
	claim.announce();
	return () => {
		S.links.claims.delete(claim);
		expectLink(state);
	};
}

/** Says it to the native side: a page through its bridge, server code as any call. `platform.allow` is about what
 *  the app calls, not this. No `redirect`: it's over. */
function expectLink(state: string, redirect?: string) {
	const page = nativeLinks();
	if (page) page.expect?.(state, redirect);
	else isolated(() => S.backend?.platformCall(JSON.stringify({ id: S.nextCallId++, service: 'deepLink', op: 'expect', args: { state, redirect } })));
}

function subscribe<T>(event: string, cb: (data: T) => void): () => void {
	let set = listeners.get(event);
	if (!set) {
		set = new Set();
		listeners.set(event, set);
	}
	set.add(cb as (data: unknown) => void);
	return () => {
		set!.delete(cb as (data: unknown) => void);
		if (set!.size === 0) listeners.delete(event);
	};
}

/** Every platform event (for diagnostics). Unsubscribe via the return value. */
export function onAnyPlatform(cb: (event: string, data: unknown) => void): () => void {
	anyListeners.add(cb);
	return () => {
		anyListeners.delete(cb);
	};
}

/**
 * Like onPlatform but unsubscribes after the first delivery. The returned
 * function cancels the subscription before the event arrives (no-op after).
 */
export function oncePlatform<T = unknown>(event: string, cb: (data: T) => void): () => void {
	let off: () => void = () => {};
	off = onPlatform(event, (data: T) => {
		off();
		cb(data);
	});
	return off;
}

// ── multi-window: window-scoped local events ────────────────────────
// One realm owns N windows — emitTo/onWindow scope the local bus to a
// window. `windowId` is a top-level field of the delivered data, mirroring
// how native window-scoped events serialize EventPayload.window_id
// ({focused, windowId}), so onWindow filters real and synthetic events alike.

/**
 * Emit a local event scoped to `windowId` (single-realm scoping — the event
 * never crosses to other processes). Delivered data:
 *   object payload    → `{...payload, windowId}` — windowId always wins
 *   primitive/array   → `{windowId, data: payload}`
 *   no payload        → `{windowId}`
 */
export function emitTo(windowId: number, event: string, payload?: unknown): void {
	const data =
		payload === undefined
			? { windowId }
			: typeof payload === 'object' && payload !== null && !Array.isArray(payload)
				? { ...(payload as Record<string, unknown>), windowId }
				: { windowId, data: payload };
	dispatchLocal(event, data);
}

/**
 * Subscribe to `event` scoped to one window — cb fires only when the
 * delivered data carries `windowId === w` (data is passed through intact,
 * windowId included). Returns the same unsubscribe handle onPlatform gives.
 */
export function onWindow<T = { windowId: number }>(
	windowId: number,
	event: string,
	cb: (data: T) => void,
): () => void {
	return onPlatform(event, (data) => {
		if ((data as { windowId?: unknown } | null)?.windowId !== windowId) return;
		cb(data as T);
	});
}


// ── Channel ─────────────────────────────────────────────────────────
// A Channel passed through callPlatform args serializes to
// '__channel__:<id>' (via toJSON); the native side streams values back as
// `channelMessage` platform events {channel: '__channel__:<id>'|'<id>', value}
// which the bus routes to onmessage.

const channels = S.channels;

/** Streaming return lane — create one, pass it in op args, receive values. */
export class Channel<T = unknown> {
	readonly id: number;
	onmessage: (value: T) => void;
	constructor(onmessage: (value: T) => void) {
		this.id = S.nextChannelId++;
		this.onmessage = onmessage;
		channels.set(this.id, this as Channel<unknown>);
	}
	/** Serialized form native ops see inside args: '__channel__:<id>'. */
	toJSON(): string {
		return `__channel__:${this.id}`;
	}
	/** Stop routing — later channelMessage events for this id are dropped. */
	dispose(): void {
		channels.delete(this.id);
	}
}

// ── PlatformTransport + mockPlatform ────────────────────────────────

/**
 * Test/dev transport double implementing the platformCall contract: records
 * every request and serves canned replies. `serve()` installs a sticky
 * per-`service.op` reply; `pushReply()` queues one-shot replies that take
 * precedence. `emit()` injects a platform event as if native sent it.
 */
export class PlatformTransport {
	requests: { id: number; service: string; op: string; args: Record<string, unknown> }[] = [];
	private queue: string[] = [];
	replies = new Map<string, unknown>();

	pushReply(reply: unknown) {
		this.queue.push(JSON.stringify(reply));
	}
	pushRaw(raw: string) {
		this.queue.push(raw);
	}
	/** Sticky reply for every `service.op` call — for multi-call inits. */
	serve(service: string, op: string, reply: unknown) {
		this.replies.set(`${service}.${op}`, reply);
	}
	/** Inject a platform event (e.g. 'appearanceChanged') into the bus. */
	emit(event: string, data: unknown) {
		handlePlatformEvent(`platform:${event}`, data);
	}
	platformCall(request: string): string {
		const parsed = JSON.parse(request);
		this.requests.push(parsed);
		const canned =
			this.queue.shift() ??
			JSON.stringify(this.replies.get(`${parsed.service}.${parsed.op}`) ?? { ok: true, value: null });
		return canned;
	}
}

/**
 * Convenience for tests and browser previews: binds a fresh
 * PlatformTransport via initPlatformForTests and returns it for stubbing.
 *
 *   const t = mockPlatform();
 *   t.serve('app', 'getInfo', { ok: true, value: { name: 'demo', … } });
 */
export function mockPlatform(opts?: PlatformInitOptions): PlatformTransport {
	const transport = new PlatformTransport();
	initPlatformForTests(transport, opts);
	return transport;
}

// ── page transport ──────────────────────────────────────────────────
// Inside the shell's WebView the native bridge is injected before any page
// script runs (main frame of the app origin only), so bind eagerly.

interface ShellBridge {
	post(request: string): void;
	setSink(fn: (name: string, data: unknown) => void): void;
}

const bridge = (globalThis as { __shell?: ShellBridge }).__shell;
if (bridge && typeof bridge.post === 'function') {
	initPlatform({
		platformCall(request: string) {
			bridge.post(request);
			return '{"pending":true}';
		},
	});
	bridge.setSink(handlePlatformEvent);
}
