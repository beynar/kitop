import type { PageServerLoad } from './$types';

// Keep ordinary launches quick. Opt in to a slow first document to see the native splash.
let cold = process.env.DASHBOARD_SLOW_START === '1';

export const load = (async ({ url, isDataRequest }) => {
	if (cold && !isDataRequest) {
		cold = false;
		await Bun.sleep(1400);
	}
	// Reports → Refresh overview is a slow navigation with only the app-wide skeleton.
	if (url.searchParams.has('refresh')) await Bun.sleep(1100);
	return {};
}) satisfies PageServerLoad;
