// Update probe used by scripts/test-update.sh: prints the running version and,
// with NOTES_UPDATE_PROBE=1, checks the feed and installs (the helper relaunches).
import { appendFileSync } from 'node:fs';
import { onDesktopReady } from 'kitop/server';

if (Bun.env.NOTES_UPDATE_PROBE) {
	const log = Bun.env.NOTES_UPDATE_PROBE_LOG ?? '/tmp/upd/probe.log';
	onDesktopReady(async () => {
		const { updater, app, deepLink, webview } = await import('kitop/platform');
		const opened = (what: string[]) => appendFileSync(`${log}.opened`, what.map((one) => `${one}\n`).join(''));
		deepLink.onOpen(({ urls }) => opened(urls));
		webview.onOpenFiles(({ paths }) => opened(paths));
		const info = await app.getInfo();
		await Bun.write(log, `started ${info.version}\n`, { createPath: true }).catch(() => {});
		if (Bun.env.NOTES_UPDATE_PROBE !== '1') return;
		try {
			const update = await updater.check();
			await Bun.write(log, `started ${info.version}\ncheck ${update ? update.version : 'none'}\n`);
			if (update) await update.downloadAndInstall();
		} catch (e) {
			await Bun.write(log, `started ${info.version}\nerror ${(e as Error).message}\n`);
		}
	});
}
