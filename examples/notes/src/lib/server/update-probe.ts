// Update probe used by scripts/test-update.sh and tests/update-real.test.ts: prints the running version and, with
// NOTES_UPDATE_PROBE=1, checks the feed and installs (the helper relaunches). `background` and `on-quit`: it only
// downloads, then waits for a file, <log>.go, to install without coming to the front, or to quit as the user does.
import { appendFileSync, existsSync } from 'node:fs';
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
		const mode = Bun.env.NOTES_UPDATE_PROBE;
		if (!['1', 'background', 'on-quit'].includes(mode!)) return;
		try {
			const update = await updater.check();
			await Bun.write(log, `started ${info.version}\ncheck ${update ? update.version : 'none'}\n`);
			if (update && mode === '1') await update.downloadAndInstall();
			else if (update) {
				await update.download();
				appendFileSync(log, `staged ${(await updater.status()).staged}\n`);
				while (!existsSync(`${log}.go`)) await Bun.sleep(50);
				if (mode === 'background') await updater.install({ relaunch: 'background' });
				else await app.quit();
			}
		} catch (e) {
			await Bun.write(log, `started ${info.version}\nerror ${(e as Error).message}\n`);
		}
	});
}
