import { error, redirect } from '@sveltejs/kit';

const loads: Record<string, number> = {};

export const load = async ({ params, url, depends }) => {
	depends('kept:data');
	loads[params.id] = (loads[params.id] ?? 0) + 1;
	if (params.id === 'broken') error(500, 'It broke');
	if (params.id === 'flaky' && loads[params.id] === 1) error(500, 'Once');
	if (params.id === 'moved') redirect(307, '/kept/arrived');
	const wait = Number(url.searchParams.get('wait'));
	if (wait) await Bun.sleep(Math.min(wait, 5000));
	if (/^once\d?$/.test(params.id) && loads[params.id]! > 1) redirect(307, url.searchParams.get('to') ?? '/kept/arrived');
	return { id: params.id, loads: loads[params.id]! };
};

export const actions = {
	default: async ({ request, params }) => {
		const form = await request.formData();
		await Bun.sleep(Math.min(Number(form.get('wait')), 5000));
		if (form.get('to')) redirect(303, String(form.get('to')));
		return { sent: String(form.get('text')), to: params.id };
	},
};
