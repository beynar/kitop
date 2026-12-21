import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

// A blocking SSR load. Last week's report is already available, this week's takes a moment.
export const load = (async ({ url, params }) => {
	if (params.period && params.period !== 'month') error(404, 'Unknown report period');
	const month = params.period === 'month';
	const last = !month && url.searchParams.get('week') === 'last';
	if (!last) await new Promise((resolve) => setTimeout(resolve, 1400));

	const projects = [
		{ name: 'Dashboard redesign', done: last ? 18 : 26, total: 32 },
		{ name: 'Billing migration', done: last ? 14 : 19, total: 24 },
		{ name: 'Customer interviews', done: last ? 10 : 12, total: 12 },
		{ name: 'Developer guides', done: last ? 6 : 12, total: 18 },
		{ name: 'Mobile launch', done: last ? 16 : 24, total: 30 }
	].map(({ name, done, total }) => month ? { name, done: done * 4 - 3, total: total * 4 } : { name, done, total });
	const done = projects.reduce((sum, p) => sum + p.done, 0);
	const total = projects.reduce((sum, p) => sum + p.total, 0);
	return { last, month, projects, done, total };
}) satisfies PageServerLoad;
