import { callPlatform, onPlatform } from './bus';
import type { WebviewSource, WebviewTarget } from './index';

export type DownloadState = 'requested' | 'downloading' | 'pausing' | 'finishing' | 'paused' | 'completed' | 'interrupted' | 'canceled';
/** Why a transfer failed. `http`: the server answered 400 or more. `network`: the connection failed, or closed early.
 *  `file`: the file can't be written where it goes, for example a folder that takes none, or a full disk. */
export type DownloadErrorCode = 'http' | 'network' | 'file' | 'unknown';
export type DownloadRecord = WebviewSource & {
	id: string; url: string; path?: string; suggestedFilename: string; mimeType: string | null;
	state: DownloadState; receivedBytes: number; totalBytes: number; fraction: number;
	/** Requires opaque resume data and a known total length. Linux: a GET over http(s), which it downloads again. */
	canResume: boolean;
	/** Opaque native checkpoint reference. WebKit bytes stay native; resume by id. */
	resumeData?: string;
	/** Bytes in the durable checkpoint; later resumes can rewind to this position. Always 0 on Linux. */
	resumeBytes?: number;
	startedAt: number; updatedAt: number;
	/** What happened, in words that can change. */
	error?: string;
	/** Only when the transfer failed: not after a pause, a cancel, or a quit in the middle. */
	errorCode?: DownloadErrorCode;
};
export type DownloadRequest = WebviewSource & { id: string; url: string; suggestedFilename: string; mimeType: string | null; size: number };
export type DownloadDecision = { path: string } | 'cancel' | 'default';

export const downloads = {
	/** One app-wide handler; latest installation wins. Await installation before starting downloads; errors/timeouts cancel. */
	async onRequested(handler: (request: DownloadRequest) => DownloadDecision | Promise<DownloadDecision>): Promise<() => Promise<void>> {
		const handlerId = crypto.randomUUID();
		const off = onPlatform<DownloadRequest & { handlerId: string }>('downloadRequested', (request) => {
			if (request.handlerId !== handlerId) return;
			void Promise.resolve().then(() => handler(request)).catch(() => 'cancel' as const).then((decision) =>
				callPlatform<null>('webview', 'decideDownload', { id: request.id, handlerId, decision }),
			).catch((error) => console.error('Download decision failed', error));
		});
		try { await callPlatform<null>('webview', 'setDownloadHandler', { handlerId }); }
		catch (error) { off(); throw error; }
		return async () => {
			await callPlatform<null>('webview', 'clearDownloadHandler', { handlerId });
			off();
		};
	},
	get: (id: string) => callPlatform<DownloadRecord | null>('webview', 'getDownload', { id }),
	list: () => callPlatform<DownloadRecord[]>('webview', 'listDownloads'),
	/** Cancel the transfer and retain resume data when the server/WebKit provides it. Linux keeps none: resume starts over. */
	pause: (id: string) => callPlatform<DownloadRecord>('webview', 'pauseDownload', { id }),
	resume: (id: string, target: WebviewTarget = {}) => callPlatform<DownloadRecord>('webview', 'resumeDownload', { ...target, id }),
	cancel: (id: string) => callPlatform<DownloadRecord>('webview', 'cancelDownload', { id, snapshot: true }),
	onChanged: (cb: (download: DownloadRecord) => void) => onPlatform('downloadChanged', cb),
};
