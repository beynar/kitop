import { page } from '$app/state';
import { goto } from '$app/navigation';
import { currentTab } from 'kitop/tabs';

export const beat = $state({ count: 0 });
export const pathInModule = () => page.url.pathname;
export const gotoInModule = (path: string) => goto(path);
/** Its tab taken first: the one it goes on with after a wait. */
export async function laterInModule(path: string) {
	const tab = currentTab();
	await new Promise((r) => setTimeout(r, 200));
	await tab.goto(path);
}
