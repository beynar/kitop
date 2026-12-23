// Never run: `tsc` in test/docker/pack.sh reads it. An app compares the code of a rejected call to
// the documented ones, and TypeScript refuses a comparison with a code the type doesn't have.
import { NativeApiError, updater } from 'kitop/platform';

export async function install(): Promise<string> {
	try {
		await (await updater.check())?.downloadAndInstall();
		return 'installed';
	} catch (error) {
		if (!(error instanceof NativeApiError)) throw error;
		if (error.code === 'aborted') return 'canceled';
		if (error.code === 'not_writable') return 'installed by someone else';
		if (error.code === 'download_failed' || error.code === 'signature_invalid') return 'try again later';
		if (error.code === 'quit_timeout') return 'the app has to quit'; // from updater.onProgress()
		return error.code === 'unavailable' ? 'no update feed' : error.message;
	}
}
