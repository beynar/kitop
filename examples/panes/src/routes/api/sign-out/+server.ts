import { forgetTabs } from 'kitop/server';

export const POST = async () => {
	await forgetTabs();
	return new Response(null, { status: 204 });
};
