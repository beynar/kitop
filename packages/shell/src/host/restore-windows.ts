// The windows created with `restore: true`, opened again at the next launch: where they were, on the
// page they were on. In the server: it outlives every page, and is still there at the quit.
//
// By label throughout: a window's public id changes when the one before it closes.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { appLifecycle } from "../platform/app-lifecycle.ts";
import { onForgetTabs, replaceFile, tabsFile } from "../platform/app-files.ts";
import { callPlatform, onPlatform } from "../platform/bus.ts";
import { webview, windows, type WindowBounds, type WindowCreateOptions, type WindowInfo, type WindowStateName } from "../platform/index.ts";
import { putBack } from "../platform/windowState.ts";
import { startPath } from "../start-path.ts";

const FILE = "restore-windows.json";
const SETTLE_MS = 400; // a window being moved says so many times a second
const SHOWN_MS = 5000; // its page loads out of sight first

interface Saved {
  options: WindowCreateOptions & { label: string };
  bounds?: WindowBounds; // not maximized
  size?: { width: number; height: number }; // its page's
  state?: WindowStateName;
  focused?: boolean; // the last one that had the keyboard
}

export interface RestoreDeps {
  /** The app's address, which isn't the same at every launch. */
  origin: string;
  /** The folder of `app.getPath('userData')`. */
  dir: string;
  /** Once a page is ready, or it took too long. */
  mainReady: Promise<unknown>;
}

/** What to open so as to be back on `url`. */
function pageAt(url: string | null, origin: string): WindowCreateOptions {
  if (!url || !URL.canParse(url)) return {};
  const u = new URL(url);
  if (u.origin === origin) return u.pathname.startsWith("/__desktop/") ? {} : { path: u.pathname + u.search + u.hash, url: undefined };
  return u.protocol === "https:" || u.protocol === "http:" ? { url } : {};
}

export async function restoreWindows({ origin, dir, mainReady }: RestoreDeps): Promise<void> {
  const open = new Map<string, Saved>();
  const waiting = new Map<string, Saved>(); // of the last launch, not opened again yet
  const placing = new Set<Saved>(); // open again, not as it was yet: its record stays as it is
  let lastFocused = "";
  let quitting = false;
  let forgotten = false; // with the tabs, while the last launch's windows were still being opened
  let written = "";

  const save = () => {
    const list = [...open, ...waiting].map(([label, w]) => ({ ...w, focused: open.has(label) ? label === lastFocused : w.focused }));
    const text = JSON.stringify({ windows: list });
    if (text === written || (!written && !list.length)) return;
    replaceFile(join(dir, FILE), text);
    written = text;
  };
  /** A window that was closed isn't coming back: nor are its tabs (<WindowTabs restore="windows">). */
  const forget = (label: string) => {
    open.delete(label);
    for (const name of [tabsFile(label), `${tabsFile(label)}.bak`]) rmSync(join(dir, name), { force: true });
  };
  // The user signed out: these windows are at that user's pages.
  onForgetTabs(() => {
    forgotten = true;
    written = "";
    open.clear();
    waiting.clear();
    for (const name of [FILE, `${FILE}.bak`]) rmSync(join(dir, name), { force: true });
  });
  const look = async (w: Saved, { windowId }: WindowInfo) => {
    const [{ bounds, state }, size, { minimized }, page] = await Promise.all([windows.getBounds(windowId), windows.getSize(windowId), windows.isMinimized(windowId), webview.getInfo({ windowId })]);
    if (!minimized) w.state = state;
    if (!minimized && state === "normal") Object.assign(w, { bounds, size });
    if (!w.options.html) Object.assign(w.options, pageAt(page.url, origin));
  };
  // One at a time, on what's really there: events can be late, and say an id that has changed since.
  let queue: Promise<void> = Promise.resolve();
  const sync = () =>
    (queue = queue
      .then(async () => {
        const rows = new Map((await windows.list()).map((row) => [row.label, row]));
        lastFocused = [...rows.values()].find((row) => row.focused)?.label ?? lastFocused;
        for (const [label, w] of open) {
          const row = rows.get(label);
          if (!row?.restore) forget(label); // closed, or another by that name since
          else if (row.visible && !placing.has(w)) await look(w, row).catch(() => {}); // closed meanwhile: the next time says so
        }
        save();
      })
      .catch((err) => console.error("[shell] the windows to open again could not be saved:", err)));
  let settling: ReturnType<typeof setTimeout> | undefined;
  const syncSoon = () => {
    if (quitting || !open.size) return;
    clearTimeout(settling);
    settling = setTimeout(sync, SETTLE_MS);
  };

  onPlatform<Saved["options"]>("windowToRestore", (options) => {
    const { label } = options;
    if (forgotten && [...placing].some((w) => w.options.label === label)) return; // being opened again as it was forgotten
    // A parent and its modal are of one run: the app opens them for something it's doing.
    if (options.modal || options.parentId != null) return;
    const w = waiting.get(label);
    open.set(label, w && placing.has(w) ? w : { options }); // or the app's own, by that name
    waiting.delete(label);
    syncSoon();
  });
  onPlatform("closed", () => void (!quitting && open.size && sync()));
  onPlatform("boundsChanged", syncSoon);
  onPlatform("focusChanged", syncSoon);
  appLifecycle.onBeforeQuit(async ({ reason }) => {
    quitting = true;
    clearTimeout(settling);
    // The user closed the last window: there's none to come back to. Its page is still there while the app asks.
    if (reason === "lastWindowClosed") for (const label of [...open.keys()]) forget(label);
    await sync();
  });

  try {
    const file = Bun.file(join(dir, FILE));
    if (!(await file.exists())) return;
    written = await file.text();
    const saved = (JSON.parse(written) as { windows?: Saved[] }).windows;
    if (!Array.isArray(saved)) return;
    for (const w of saved) if (typeof w?.options?.label === "string" && !open.has(w.options.label)) waiting.set(w.options.label, w);
  } catch (err) {
    return console.error("[shell] the windows of the last launch could not be read:", err);
  }
  if (!waiting.size) return;

  const already = async () => new Map((await windows.list()).map((row) => [row.label, row]));
  // A row's `visible` isn't enough: on macOS a window is there, see-through, until its page is.
  const seen = (windowId: number) => callPlatform<boolean>("window", "isVisible", { windowId }).catch(() => false);
  // Before the main window is on a page of the app, there's no session yet that the others could have. Whether
  // it shows doesn't say: with a splash, or `hiddenUntilReady: false`, it does from the start.
  const mainThere = await webview.getInfo({ windowId: 0 }).then(({ url, loading }) => !loading && !!pageAt(url, origin).path, () => false);
  if (!mainThere) await mainReady;
  const shown: { w: Saved; id: number }[] = [];
  const list = [...waiting.values()].sort((a, b) => Number(a.focused ?? false) - Number(b.focused ?? false)); // that one above the others
  for (const w of list) {
    if (quitting || forgotten) return;
    const { label } = w.options;
    // Opened by the app itself, or still there: `vite dev` started its server again.
    const there = (await already()).get(label);
    if (there) {
      waiting.delete(label);
      if (!there.restore) forget(label);
      else if (!open.has(label)) open.set(label, w);
      continue;
    }
    placing.add(w);
    try {
      const start = await startPath(join(dir, tabsFile(label)), "");
      if (forgotten) return;
      // The options as they went to the system the first time: not through windows.create, which prepares them.
      const { windowId } = await callPlatform<{ windowId: number }>("window", "create", {
        ...w.options,
        ...(start && { path: start, url: undefined }),
        focus: !!w.focused,
        restore: true,
        animate: false,
      });
      if (w.bounds && w.size && !w.options.anchor) await putBack(w.bounds, w.size, windowId);
      if (w.options.visible !== false) shown.push({ w, id: windowId });
    } catch (err) {
      console.error(`[shell] the window ${label} could not be opened again:`, err);
    } finally {
      waiting.delete(label);
      if (forgotten) placing.delete(w);
    }
  }
  // Once they show: maximizing would show one before its page is there.
  for (const end = Date.now() + SHOWN_MS; Date.now() < end; await Bun.sleep(50)) {
    const rows = await already();
    const there = shown.flatMap(({ w }) => rows.get(w.options.label) ?? []); // or closed meanwhile
    if ((await Promise.all(there.map((row) => seen(row.windowId)))).every(Boolean)) break;
  }
  // Windows gives the keyboard to a window it maximizes: the one that had it gets it back. The user gives it to
  // the one they click, and it stays there.
  const focused = async () => [...(await already()).values()].find((row) => row.focused)?.label;
  await sync();
  let last = await focused();
  let front = last;
  const byUser = async () => {
    const now = await focused();
    if (now !== last) front = now;
  };
  for (const { w, id } of shown) {
    if (w.state !== "maximized") continue;
    await byUser();
    const row = (await already()).get(w.options.label);
    // Or another by that name, since. The first window's id is 0, whichever that is by now.
    if (!row?.restore || (row.windowId !== id && row.windowId !== 0) || open.get(w.options.label) !== w) continue;
    await windows.maximize(row.windowId).catch(() => {});
    last = await focused();
  }
  await byUser();
  placing.clear();
  const back = front === undefined ? undefined : (await already()).get(front);
  // The main window goes above the ones that came after it too, unless one of them was the last in use.
  if (back && (!back.focused || (front === "main" && !list.some((w) => w.focused)))) await windows.focus(back.windowId).catch(() => {});
  if (!quitting) await sync();
}
