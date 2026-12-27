import { query } from '$app/server';

const reads: Record<string, number> = {};
/** How many times the server was asked for `id`. One in `slow` takes its time. */
export const reading = query('unchecked', async (id: string) => {
	const count = (reads[id] = (reads[id] ?? 0) + 1);
	await Bun.sleep(id.startsWith('slow') ? 5000 * (count - 1) : 100);
	return count;
});
