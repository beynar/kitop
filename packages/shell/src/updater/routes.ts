// The updater for the app's own pages, over its server:
//
//   POST /__desktop/update/check                → the update, or null
//   POST /__desktop/update/install  { call }    → null once the app is quitting, or { pending: true },
//                                                 with `progress` when it joins one under way: downloadAndInstall()
//   POST /__desktop/update/download { call }    → the same, null once it's ready
//   POST /__desktop/update/leave    { call, relaunch } → the same, for the version that's ready: install()
//   POST /__desktop/update/wait     { call }    → the same, for a call still pending
//   POST /__desktop/update/cancel   { call }    → null
//   POST /__desktop/update/status               → { progress, staged, failure }
//   POST /__desktop/update/dismiss              → null
//
// `call` is the page's own id for its call: a page can't send an AbortSignal. `pending` because
// WebKit is reported to drop a request after 60 s of silence, and a download can take longer. Nothing here
// watches the page itself: closed or reloaded, it cancels nothing.
import type { UpdateProgress } from "./events.ts";
import type { Installer } from "./install.ts";

export const UPDATE_PATH = "/__desktop/update/";
const HOLD_MS = 25_000;
/** How long the end of an install waits for its page to ask, and a cancel for an install that's behind it. */
const KEEP_MS = 60_000;

type Outcome = { ok: true } | { ok: false; error: any };
interface Call {
	stop: AbortController;
	outcome?: Promise<Outcome>;
}

const failed = (code: string, message: string, status = 500) => Response.json({ code, message }, { status });

export function updateRoutes(installer: Installer | null, holdMs = HOLD_MS) {
	const calls = new Map<string, Call>();
	const callOf = (id: string) => {
		let call = calls.get(id);
		if (!call) calls.set(id, (call = { stop: new AbortController() }));
		return call;
	};
	const forget = (id: string) => void setTimeout(() => calls.delete(id), KEEP_MS).unref?.();

	async function answer(outcome: Promise<Outcome>): Promise<Response> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const held = new Promise<null>((resolve) => (timer = setTimeout(resolve, holdMs, null)));
		const end = await Promise.race([outcome, held]);
		clearTimeout(timer);
		if (!end) return Response.json({ pending: true }, { status: 202 });
		if (!end.ok) throw end.error;
		return Response.json(null);
	}

	async function handle(req: Request, op: string): Promise<Response> {
		if (!installer) return failed("unavailable", "no `update` option in the desktop adapter config", 501);
		try {
			if (op === "check") return Response.json(await installer.check());
			if (op === "status") return Response.json(await installer.status());
			if (op === "dismiss") {
				await installer.dismissFailure();
				return Response.json(null);
			}
			const body = (await req.json().catch(() => null)) as { call?: unknown; relaunch?: unknown } | null;
			const id = typeof body?.call === "string" && /^[\w-]{1,64}$/.test(body.call) ? body.call : null;
			if (op === "install" && !id) {
				await installer.downloadAndInstall();
				return Response.json(null);
			}
			if (op !== "install" && op !== "download" && op !== "leave" && op !== "wait" && op !== "cancel") return failed("unknown", `unknown update op ${op}`, 404);
			if (!id) return failed("invalid_args", `update ${op}: \`call\` is required`, 400);
			if (op === "wait" && !calls.get(id)?.outcome) return failed("internal", "the app's server lost this install");
			// A cancel can get here before the install it's for: that one then ends at once.
			const call = callOf(id);
			if (op === "cancel") {
				call.stop.abort();
				if (!call.outcome) forget(id);
				return Response.json(null);
			}
			let joined: UpdateProgress | undefined;
			const options = { signal: call.stop.signal, onProgress: (progress: UpdateProgress) => (joined ??= progress) };
			const start = () => {
				if (op === "leave") return installer.install({ relaunch: body?.relaunch === "background" ? "background" : undefined });
				return op === "download" ? installer.download(options) : installer.downloadAndInstall(options);
			};
			call.outcome ??= start()
				.then((): Outcome => ({ ok: true }), (error): Outcome => ({ ok: false, error }))
				.finally(() => forget(id));
			// Told during the call itself: only this page has to know, and it isn't broadcast again.
			if (joined) return Response.json({ pending: true, progress: joined }, { status: 202 });
			return await answer(call.outcome);
		} catch (err: any) {
			return failed(err?.code ?? "internal", String(err?.message ?? err));
		}
	}

	return (req: Request, url: URL, origin: string): Response | Promise<Response> | undefined => {
		if (!url.pathname.startsWith(UPDATE_PATH) || req.method !== "POST") return;
		// Same-origin only: the session cookie is SameSite=Strict, Origin pins it further.
		if (req.headers.get("origin") !== origin) return new Response("Forbidden", { status: 403 });
		return handle(req, url.pathname.slice(UPDATE_PATH.length));
	};
}
