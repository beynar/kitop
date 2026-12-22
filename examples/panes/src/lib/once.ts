let mark: HTMLElement | undefined;
/** As a library does with an element of its own: made at the first call, there for good. */
export function markOnce(): void {
	if (mark) return;
	mark = document.createElement('div');
	mark.id = 'once';
	document.body.insertBefore(mark, document.body.firstElementChild);
}
