import { error, redirect } from '@sveltejs/kit';
import { query } from '$app/server';

const reads: Record<string, number> = {};
/** How many times the server was asked for `id`. What the second time does is in its name. */
export const reading = query('unchecked', async (id: string) => {
	const count = (reads[id] = (reads[id] ?? 0) + 1);
	const second = count === 2 ? id : '';
	await Bun.sleep(second.startsWith('slow') ? 4500 : /^(pause|departs)/.test(second) ? 600 : 100);
	if (/^(leaves|departs)/.test(second)) redirect(303, '/kept/arrived');
	if (second === 'fails') error(500, 'It failed');
	return count;
});

export const ticks = query.live(async function* () {
	for (let n = 1; ; n++) {
		yield n;
		await Bun.sleep(50);
	}
});
