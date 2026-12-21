import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load = (async ({ url }) => {
	if (url.searchParams.has('wait')) await new Promise((resolve) => setTimeout(resolve, 750));
	if (url.searchParams.has('fail')) error(503, 'unavailable');
}) satisfies PageServerLoad;
