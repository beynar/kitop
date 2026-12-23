import { expect, test } from 'bun:test';
import { deliverPlatformEvent, mockPlatform, observePlatform, oncePlatform, onPlatform, pastPlatformEvents } from './bus';

const tick = () => new Promise<void>((resolve) => queueMicrotask(resolve));

// One test: what the bus kept lasts as long as the file.
test('a link that comes before any listener goes to the first ones, once', async () => {
	mockPlatform();
	const kitop: unknown[] = [];
	observePlatform('openUrls', (e) => kitop.push(e));
	deliverPlatformEvent('openUrls', { urls: ['app://start'] });
	expect(kitop).toEqual([{ urls: ['app://start'] }]); // kitop's own listener doesn't take it

	const first: unknown[] = [], together: unknown[] = [], late: unknown[] = [];
	onPlatform('openUrls', () => { throw new Error('a listener that throws'); })();
	const off = onPlatform('openUrls', (e) => first.push(e));
	const offTogether = onPlatform('openUrls', (e) => together.push(e));
	expect(first).toEqual([]);
	await tick();
	expect([first, together]).toEqual([[{ urls: ['app://start'] }], [{ urls: ['app://start'] }]]);
	onPlatform('openUrls', (e) => late.push(e))();
	const offLate = onPlatform('openUrls', (e) => late.push(e));
	await tick();
	expect(late).toEqual([]);

	deliverPlatformEvent('openUrls', { urls: ['app://next'] });
	expect([first.length, together.length, late.length, kitop.length]).toEqual([2, 2, 1, 2]);
	off(); offTogether(); offLate();

	// Nothing listens any more: kept again. once() takes one of them, and leaves the other.
	deliverPlatformEvent('openUrls', { urls: ['app://a'] });
	deliverPlatformEvent('openUrls', { urls: ['app://b'] });
	const once: unknown[] = [], rest: unknown[] = [];
	oncePlatform('openUrls', (e) => once.push(e));
	await tick();
	onPlatform('openUrls', (e) => rest.push(e));
	await tick();
	expect([once, rest]).toEqual([[{ urls: ['app://a'] }], [{ urls: ['app://b'] }]]);
	expect(pastPlatformEvents<{ urls: string[] }>('openUrls').flatMap((e) => e.urls)).toEqual(['app://start', 'app://next', 'app://a', 'app://b']);

	// Other events aren't kept.
	deliverPlatformEvent('openFiles', { paths: ['/a'] });
	const files: unknown[] = [];
	onPlatform('openFiles', (e) => files.push(e));
	await tick();
	expect(files).toEqual([]);
});
