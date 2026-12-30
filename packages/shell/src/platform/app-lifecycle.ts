import { callPlatform, NativeApiError, onPageRestored, onPlatform, onPlatformReady } from './bus';

/** `update`: `host.update.install({ relaunch: 'background' })`, with nobody there to answer a question. */
export type QuitReason = 'api' | 'menu' | 'lastWindowClosed' | 'logout' | 'shutdown' | 'system' | 'signal' | 'update';
export interface QuitRequest {
	requestId: number;
	reason: QuitReason;
	/** Each phase is bounded by this native deadline (Unix milliseconds). */
	deadline: number;
}
export type QuitDecision = 'quit' | 'cancel';
export interface QuitQuestion extends QuitRequest {
	/** The user is being asked, in a page: this guard has no deadline any more. The system's dialogs (`host.dialog`,
	 *  `confirm()`) hold the app by themselves while they're open. Not for `update`. */
	hold(): void;
}
type Phase = 'quitRequested' | 'beforeQuit' | 'willQuit';

/** `builtIn`: kitop's own question. Windows' end of session doesn't wait for it. */
export function subscribeQuit(phase: Phase, callback: (request: QuitQuestion) => unknown, builtIn = false): () => void {
	const token = crypto.randomUUID();
	let active = true;
	const off = onPlatform<QuitRequest & { tokens?: string[] }>(phase, async (request) => {
		if (!active) return;
		// Older/non-macOS backends have an observational willQuit event only.
		// Preserve its parameterless listeners without claiming an awaited phase.
		if (!request.tokens) {
			if (phase === 'willQuit') {
				try { await callback({ ...request, hold() {} }); } catch (error) { console.error('[shell] willQuit handler failed', error); }
			}
			return;
		}
		if (!request.tokens.includes(token)) return;
		const reply = (decision: QuitDecision | 'hold') => callPlatform('app', 'replyQuit', { token, phase, requestId: request.requestId, decision }).catch(() => {});
		let decision: QuitDecision = 'quit';
		try {
			const result = await callback({ ...request, hold: () => void reply('hold') });
			if (phase === 'quitRequested' && result !== 'quit') decision = 'cancel';
		} catch (error) {
			console.error(`[shell] ${phase} handler failed`, error);
			if (phase === 'quitRequested') decision = 'cancel';
		}
		await reply(decision);
	});
	const announce = () => {
		if (active) void callPlatform('app', 'subscribeQuit', { token, phase, ...(builtIn && { builtIn }) }).catch((error) => {
			if (phase === 'willQuit' && error instanceof NativeApiError && error.code === 'unsupported') return;
			console.error('[shell] quit subscription failed', error);
		});
	};
	onPlatformReady(announce);
	const forget = onPageRestored(announce);
	return () => {
		if (!active) return;
		active = false;
		off();
		forget();
		void callPlatform('app', 'unsubscribeQuit', { token }).catch(() => {});
	};
}

/** All registered page and server guards vote; any cancel keeps every window alive. */
export const appLifecycle = {
	onQuitRequested: (callback: (request: QuitQuestion) => QuitDecision | Promise<QuitDecision>) => subscribeQuit('quitRequested', callback),
	/** Runs after every guard allows quit, while windows and the server still exist. */
	onBeforeQuit: (callback: (request: QuitRequest) => void | Promise<void>) => subscribeQuit('beforeQuit', callback),
	/** Final bounded cleanup phase, after beforeQuit completes. Cannot veto. */
	onWillQuit: (callback: (request: QuitRequest) => void | Promise<void>) => subscribeQuit('willQuit', callback),
};
