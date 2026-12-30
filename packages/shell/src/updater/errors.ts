export type UpdateErrorCode =
	| "config_invalid"
	| "manifest_fetch_failed"
	| "manifest_invalid"
	| "signature_invalid"
	| "manifest_expired"
	| "name_mismatch"
	| "channel_mismatch"
	| "download_failed"
	| "aborted"
	| "size_mismatch"
	| "hash_mismatch"
	| "extract_failed"
	| "layout_invalid"
	| "install_not_found"
	| "not_writable"
	| "helper_failed"
	/** Nothing is downloaded and ready to install. */
	| "not_staged"
	/** Not now: a quit guard said no, or a page has something that isn't saved. The update stays ready. */
	| "busy";

export class UpdateError extends Error {
	readonly code: UpdateErrorCode;
	constructor(code: UpdateErrorCode, message: string, options?: { cause?: unknown }) {
		super(message, options);
		this.name = "UpdateError";
		this.code = code;
	}
}
