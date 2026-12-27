import { reading } from '#lib/read.remote';

/** Reads in the page's `load`: a remote query at once, another once it has waited, and with a `Request` of its own. */
export const load = async ({ params, fetch, url }) => {
	const count = await reading(params.id);
	const later = await reading(`${params.id}-later`);
	const cached = await (await fetch(new Request(new URL('/api/count', url)))).text();
	return { id: params.id, count, later, cached };
};
