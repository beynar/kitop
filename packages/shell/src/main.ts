// UI-thread half of the shell. Runs on Bun's main thread, which becomes the
// native UI thread: once shell_run() is entered, this thread's JS event loop is
// frozen until the run loop stops. Everything the app does happens in the Worker.
import { dirname, resolve } from "node:path";
import { openNative, openedWith, cstr } from "./ffi.ts";
import { logCrash, logFilePath, redirectConsole, shouldLogToFile } from "./logging.ts";
import { moveToApplications } from "./updater/applications.ts";
import { isCompiledBinary } from "./updater/platform.ts";
import { takeScene } from "./updater/scene.ts";
import type { LaunchAsked } from "./updater/index.ts";
import { countUpdateLaunch, shellUpdater } from "./updater/startup.ts";
import type { InitMessage, ShellOptions } from "./types.ts";

export async function runShell(opts: ShellOptions): Promise<never> {
  try {
    return await run(opts);
  } catch (error: any) {
    logCrash(logFilePath(opts.identifier), "main", `the app could not start: ${error?.stack ?? error}`);
    throw error;
  }
}

async function run(opts: ShellOptions): Promise<never> {
  const logFile = shouldLogToFile() ? logFilePath(opts.identifier) : undefined;
  if (logFile) redirectConsole(logFile, "main");
  // Before the launch counts for an update, and before the server: a process that leaves now is neither a launch nor a crash.
  if (opts.update?.moveToApplications && isCompiledBinary() && (await moveToApplications({ appName: opts.appName, identifier: opts.identifier, version: opts.version ?? "0.0.0", update: opts.update, args: process.argv.slice(2), opened: () => openedWith(opts.lib) }))) return new Promise<never>(() => {});
  // Before anything that can crash: a version that dies in its native layer counts too. And before
  // `opts.lib` is read: it can be one of the files an update that was cut short has left to put in place.
  const updater = opts.update && isCompiledBinary() ? shellUpdater(opts.update, opts.version ?? "0.0.0", opts.identifier) : null;
  const launch: LaunchAsked = process.platform === "darwin" ? { args: process.argv.slice(2), links: () => openedWith(opts.lib) } : { args: process.argv.slice(2), single: opts.singleInstance ?? false };
  if (updater && (await countUpdateLaunch(updater, launch))) return new Promise<never>(() => {});
  // After an update in the background: where the app was.
  const scene = updater && takeScene(updater.dataDir);
  // The server starts loading while the window is made (~200 ms); it waits for `init` to serve.
  // This thread's events only arrive once the run loop has stopped: what watches the server while
  // the app runs is on another thread (supervisor.ts, the Worker `createWorker` gives a built app).
  const worker = opts.createWorker();
  worker.addEventListener("error", (e) => console.error("[shell] worker error:", e.message));
  let ui: ReturnType<typeof openNative>;
  try {
    ui = openNative(opts.lib);
  } catch (error) {
    worker.terminate();
    throw error;
  }
  // `window: false` (menu-bar apps): the run loop still needs a window; keep it hidden.
  const win = opts.window === false ? { visible: false, hiddenUntilReady: false } : opts.window;
  // The dev image has an absolute path. Packaged images travel with the executable.
  const splash = opts.splash?.image
    ? { ...opts.splash, image: resolve(dirname(process.execPath), process.platform === "darwin" ? "../Resources" : ".", opts.splash.image) }
    : opts.splash;
  const windowId = ui.shell_window_create(
    // `version`: app.getVersion on Linux/Windows (macOS reads Info.plist).
    // `args`/`cwd`: URLs and documents the app was opened with (Linux/Windows; macOS gets Apple events).
    cstr(JSON.stringify({ title: opts.appName, appName: opts.appName, identifier: opts.identifier, windowless: opts.window === false, version: opts.version, args: process.argv.slice(2), cwd: process.cwd(), singleInstance: opts.singleInstance ?? false, quitOnLastWindowClosed: opts.quitOnLastWindowClosed ?? true, appIcon: opts.appIcon, testChannel: opts.testChannel ?? false, usageDescriptions: opts.usageDescriptions, protocols: opts.protocols, ...win, splash, ...(scene && { scene }) })),
  );
  if (windowId <= 0) {
    worker.terminate();
    throw new Error(`shell_window_create failed (${windowId})`);
  }
  // One app at a time: it has waited in there for the one that was quitting, which can have left an update to install.
  if (updater && launch.single && (await updater.giveWay(launch))) return new Promise<never>(() => {});
  if (opts.pagePermissions) ui.shell_set_page_permissions(cstr(JSON.stringify(opts.pagePermissions)));
  for (const plugin of opts.plugins ?? []) {
    const rc = ui.shell_load_plugin(cstr(plugin));
    if (rc !== 0) console.error(`[shell] native plugin failed to load (${rc}): ${plugin}`);
  }

  // One-time secret the Worker trades for an HttpOnly session cookie, so other
  // local processes and web pages can't drive the app's localhost server.
  const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
  const shutdownDone = new Promise<void>((resolve) => {
    worker.addEventListener("message", (e: MessageEvent) => {
      if (e.data?.type === "shutdown-complete") resolve();
    });
    worker.addEventListener("close", () => resolve());
  });
  worker.postMessage({ type: "init", lib: opts.lib, windowId, secret, appName: opts.appName, identifier: opts.identifier, version: opts.version ?? "0.0.0", update: opts.update, url: opts.url, path: scene?.path, logFile } satisfies InitMessage);

  const rc = ui.shell_run(); // blocks: [NSApp run]

  // Backends that return from the loop finish Worker cleanup here. macOS runs
  // that cleanup in willQuit before AppKit's affirmative termination reply exits.
  worker.postMessage({ type: "shutdown" });
  const timeout = opts.shutdownTimeoutMs ?? 3000;
  await Promise.race([shutdownDone, Bun.sleep(timeout)]);
  process.exit(rc < 0 ? 1 : 0);
}
