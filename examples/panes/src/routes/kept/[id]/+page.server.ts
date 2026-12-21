import { error, redirect } from '@sveltejs/kit';

const loads: Record<string, number> = {};

export const load = async ({ params, url, depends }) => {
	depends('kept:data');
	loads[params.id] = (loads[params.id] ?? 0) + 1;
	if (params.id === 'broken') error(500, 'It broke');
	if (params.id === 'moved') redirect(307, '/kept/arrived');
	const wait = Number(url.searchParams.get('wait'));
	if (wait) await Bun.sleep(Math.min(wait, 5000));
	return { id: params.id, loads: loads[params.id]! };
};

export const actions = { default: async ({ request, params }) => ({ sent: String((await request.formData()).get('text')), to: params.id }) };
