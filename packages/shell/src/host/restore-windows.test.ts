import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deliverPlatformEvent, initPlatformForTests } from "../platform/bus.ts";
import { forgetTabs, tabsFile } from "../platform/app-files.ts";
import { onScreen } from "../platform/on-screen.ts";
import { restoreWindows } from "./restore-windows.ts";

const ORIGIN = "http://127.0.0.1:4000";
const TITLE_BAR = 28;
type Win = { label: string; restore: boolean; focused: boolean; visible: boolean; state: string; minimized: boolean; shown?: boolean; loading?: boolean; bounds: { x: number; y: number; width: number; height: number }; url: string };

/** One run of the app: its windows, and the calls that made them. */
function launch(dir: string, { mainReady = Promise.resolve() as Promise<unknown> } = {}) {
  const wins: Win[] = [{ label: "main", restore: false, focused: true, visible: true, state: "normal", minimized: false, bounds: { x: 0, y: 0, width: 800, height: 600 }, url: `${ORIGIN}/` }];
  const calls: { op: string; args: any }[] = [];
  const hooks = new Map<string, (args: any) => unknown>();
  let quitToken = "";
  // A window's public id: 0 for the first, whichever that is by now.
  const at = (id: number): Win => wins[id === 0 ? 0 : wins.findIndex((w) => `id-${w.label}` === ids.get(id))]!;
  const ids = new Map<number, string>();
  let next = 2;
  const idOf = (w: Win) => (wins[0] === w ? 0 : [...ids].find(([, name]) => name === `id-${w.label}`)![0]);
  const focus = (one?: Win) => wins.forEach((w) => (w.focused = w === one));
  const ops: Record<string, (args: any) => unknown> = {
    "app.getPath": () => dir,
    "app.subscribeQuit": (a) => void (quitToken = a.token),
    "app.replyQuit": () => null,
    "screen.getAllDisplays": () => [{ workArea: { x: 0, y: 25, width: 1440, height: 875 } }],
    "window.list": () => wins.map((w) => ({ windowId: idOf(w), label: w.label, restore: w.restore, focused: w.focused, visible: w.visible, bounds: w.bounds })),
    "window.create": (a) => {
      if (a.fails || wins.some((w) => w.label === a.label)) throw new Error("invalid");
      const w: Win = { label: a.label, restore: !!a.restore, focused: false, visible: !a.slow, state: "normal", minimized: false, bounds: { x: 100, y: 100, width: a.width ?? 1024, height: a.height ?? 720 }, url: a.url ?? ORIGIN + (a.path ?? "/") };
      wins.push(w);
      if (a.focus !== false) focus(w);
      ids.set(next++, `id-${w.label}`);
      if (w.restore) deliverPlatformEvent("windowToRestore", a);
      return { windowId: next - 1, label: w.label };
    },
    "window.getBounds": (a) => ({ bounds: at(a.windowId).bounds, state: at(a.windowId).state }),
    "window.getSize": (a) => ({ width: at(a.windowId).bounds.width, height: at(a.windowId).bounds.height - TITLE_BAR }),
    "window.isMinimized": (a) => ({ minimized: at(a.windowId).minimized }),
    "window.setPosition": (a) => void Object.assign(at(a.windowId).bounds, { x: a.x, y: a.y }),
    "window.setSize": (a) => void Object.assign(at(a.windowId).bounds, { width: a.width, height: a.height + TITLE_BAR }),
    "window.isVisible": (a) => at(a.windowId).visible && at(a.windowId).shown !== false,
    "window.maximize": (a) => {
      at(a.windowId).state = "maximized";
      focus(at(a.windowId)); // Windows does
    },
    "window.focus": (a) => focus(at(a.windowId)),
    "webview.getInfo": (a) => ({ url: at(a.windowId).url, loading: !!at(a.windowId).loading }),
  };
  initPlatformForTests({
    platformCall(request: string) {
      const { service, op, args } = JSON.parse(request);
      calls.push({ op: `${service}.${op}`, args });
      hooks.get(`${service}.${op}`)?.(args);
      try {
        return JSON.stringify({ ok: true, value: ops[`${service}.${op}`]?.(args) ?? null });
      } catch (err) {
        return JSON.stringify({ ok: false, error: { code: "invalid_args", message: String(err) } });
      }
    },
  });
  return {
    wins,
    named: (label: string) => wins.find((w) => w.label === label),
    create: (args: any) => ops["window.create"]!(args),
    created: () => calls.filter((c) => c.op === "window.create").map((c) => c.args),
    focus: (label: string) => focus(wins.find((w) => w.label === label)),
    focused: () => wins.find((w) => w.focused)?.label,
    raised: () => calls.filter((c) => c.op === "window.focus").map((c) => c.args.windowId),
    close(label: string) {
      wins.splice(wins.findIndex((w) => w.label === label), 1);
      deliverPlatformEvent("closed", { windowId: 0 });
    },
    async quit(reason: string) {
      deliverPlatformEvent("beforeQuit", { requestId: 1, reason, deadline: Date.now() + 1000, tokens: [quitToken] });
      while (!calls.some((c) => c.op === "app.replyQuit")) await Bun.sleep(1);
    },
    on: (op: string, fn: (args: any) => unknown) => void hooks.set(op, fn),
    start: () => restoreWindows({ origin: ORIGIN, dir, mainReady }),
  };
}
const folder = () => mkdtempSync(join(tmpdir(), "kitop-windows-"));
const saved = (dir: string) => JSON.parse(readFileSync(join(dir, "restore-windows.json"), "utf8")).windows;
let app: ReturnType<typeof launch>;
// The listeners of a run outlive it here: once it has quit, they do nothing.
afterEach(() => app.quit("api"));

test("windows open at the quit come back where they were, on the page they were on", async () => {
  const dir = folder();
  app = launch(dir);
  await app.start();
  expect(existsSync(join(dir, "restore-windows.json"))).toBe(false); // nothing to write for an app that has none
  app.create({ label: "note-1", path: "/notes/1", restore: true, focus: false, title: "One", width: 500, height: 400, animate: { duration: 200 } });
  app.create({ label: "note-2", path: "/notes/2", restore: true });
  app.create({ label: "about", path: "/about" });
  app.create({ label: "sheet", path: "/pick", restore: true, parentId: 2, modal: true });
  app.create({ label: "child", path: "/pick", restore: true, parentId: 0 }); // the main window's
  Object.assign(app.named("note-1")!, { url: `${ORIGIN}/notes/7?edit#end`, bounds: { x: 300, y: 200, width: 640, height: 480 } });
  Object.assign(app.named("note-2")!, { state: "maximized", bounds: { x: 0, y: 25, width: 1440, height: 875 } });
  app.focus("note-1");
  await app.quit("menu");
  expect(saved(dir).map((w: any) => w.options.label)).toEqual(["note-1", "note-2"]);

  app = launch(dir);
  await app.start();
  const [first, second] = app.created();
  // The last one with the keyboard comes last, above the others, and takes it.
  expect(first).toMatchObject({ label: "note-2", path: "/notes/2", restore: true, focus: false });
  expect(second).toMatchObject({ label: "note-1", path: "/notes/7?edit#end", title: "One", restore: true, animate: false, focus: true });
  expect(app.wins.map((w) => w.label)).toEqual(["main", "note-2", "note-1"]);
  expect(app.named("note-1")!.bounds).toEqual({ x: 300, y: 200, width: 640, height: 480 });
  expect(app.named("note-2")!.state).toBe("maximized");
  expect(app.focused()).toBe("note-1"); // though the other was maximized after it opened
  expect(saved(dir).map((w: any) => w.options.label).sort()).toEqual(["note-1", "note-2"]);
});

test("a window the user closed doesn't, nor do its tabs", async () => {
  const dir = folder();
  app = launch(dir);
  await app.start();
  app.create({ label: "app-t1", path: "/a", restore: true });
  app.create({ label: "app-t2", path: "/b", restore: true });
  app.focus("main");
  for (const name of ["tabs-app.json", tabsFile("app-t1"), `${tabsFile("app-t1")}.bak`, tabsFile("app-t2")]) writeFileSync(join(dir, name), '{"start":"/b?tab"}');
  app.close("app-t1");
  await Bun.sleep(20);
  expect(existsSync(join(dir, tabsFile("app-t1"))) || existsSync(join(dir, `${tabsFile("app-t1")}.bak`))).toBe(false);
  expect(saved(dir).map((w: any) => w.options.label)).toEqual(["app-t2"]);
  // The main one goes first: the ids of the others change.
  app.close("main");
  await app.quit("signal");

  app = launch(dir);
  await app.start();
  expect(app.created()).toMatchObject([{ label: "app-t2", path: "/b?tab" }]); // where its tabs were
  expect(app.raised()).toEqual([0]); // the main window stays above it
  expect(existsSync(join(dir, "tabs-app.json"))).toBe(true);

  // Closed one after the other, the last one ends the app: there is nothing to come back to.
  app.close("main");
  await app.quit("lastWindowClosed");
  expect(saved(dir)).toEqual([]);
  expect(existsSync(join(dir, tabsFile("app-t2")))).toBe(false);
  app = launch(dir);
  await app.start();
  expect(app.created()).toEqual([]);
});

test("the tabs forgotten for a user who signs out: the windows open then don't come back, those opened after do", async () => {
  const dir = folder();
  app = launch(dir);
  await app.start();
  app.create({ label: "theirs", path: "/private", restore: true });
  await Bun.sleep(500);
  expect(saved(dir).length).toBe(1);
  await forgetTabs();
  expect(existsSync(join(dir, "restore-windows.json")) || existsSync(join(dir, "restore-windows.json.bak"))).toBe(false);
  app.create({ label: "after", path: "/open", restore: true });
  await app.quit("menu");
  expect(readFileSync(join(dir, "restore-windows.json"), "utf8")).not.toContain("/private");
  expect(saved(dir).map((w: any) => w.options.label)).toEqual(["after"]);
});

test("forgotten while they are being opened again: none more, and the one on its way isn't kept", async () => {
  const dir = folder();
  const windows = ["a", "b", "c"].map((label) => ({ options: { label, path: `/${label}`, restore: true } }));
  writeFileSync(join(dir, "restore-windows.json"), JSON.stringify({ windows }));
  app = launch(dir);
  app.on("window.create", (a) => a.label === "b" && void forgetTabs());
  await app.start();
  expect(app.created().map((a) => a.label)).toEqual(["a", "b"]);
  await app.quit("menu");
  expect(existsSync(join(dir, "restore-windows.json"))).toBe(false);
});

test("a window already there is left alone, one that can't be opened doesn't hold up the others", async () => {
  const dir = folder();
  const w = (label: string, options = {}) => ({ options: { label, path: "/", restore: true, ...options }, bounds: { x: 5000, y: 5000, width: 300, height: 200 }, size: { width: 300, height: 200 - TITLE_BAR } });
  writeFileSync(join(dir, "restore-windows.json"), JSON.stringify({ windows: [w("mine"), w("broken", { fails: true }), { bad: true }, w("last")] }));
  app = launch(dir);
  app.create({ label: "mine", path: "/mine" });
  const error = console.error;
  const errors: unknown[] = [];
  console.error = (...args) => void errors.push(args[0]);
  await app.start();
  expect(errors).toEqual(["[shell] the window broken could not be opened again:"]);
  expect(app.wins.map((x) => x.label)).toEqual(["main", "mine", "last"]);
  expect(app.named("mine")!.bounds.x).toBe(100);
  expect(app.named("last")!.bounds).toEqual({ x: 1140, y: 700, width: 300, height: 200 }); // its monitor is gone

  await app.quit("api");
  writeFileSync(join(dir, "restore-windows.json"), "{ cut off");
  app = launch(dir);
  await app.start();
  console.error = error;
  expect(app.wins.length).toBe(1);
});

test("one takes its time: the others keep what they were, and the app's own window by a saved name is its own", async () => {
  const dir = folder();
  const w = (label: string, options = {}) => ({ options: { label, path: "/", restore: true, ...options }, bounds: { x: 100, y: 100, width: 300, height: 200 }, size: { width: 300, height: 200 - TITLE_BAR }, state: "maximized" });
  writeFileSync(join(dir, "restore-windows.json"), JSON.stringify({ windows: [w("first"), w("app-own"), w("app-kept"), w("closed"), w("again"), w("slow", { slow: true })] }));
  app = launch(dir);
  app.create({ label: "app-own", path: "/new" });
  const done = app.start();
  app.create({ label: "app-kept", path: "/new", restore: true });
  while (!app.named("slow")) await Bun.sleep(1);
  deliverPlatformEvent("boundsChanged", { windowId: 2 });
  await Bun.sleep(600); // looked at meanwhile
  expect(app.named("first")!.state).toBe("normal"); // not before they all show
  // Closed, and another made by that name meanwhile. The user is in one of the others.
  app.close("closed");
  app.create({ label: "closed", path: "/other" });
  app.close("again");
  app.create({ label: "again", path: "/other", restore: true });
  app.focus("app-own");
  app.named("slow")!.visible = true;
  await done;
  expect([app.named("closed")!.state, app.named("again")!.state]).toEqual(["normal", "normal"]);
  expect(app.focused()).toBe("app-own");
  expect([app.named("first")!.state, app.named("slow")!.state]).toEqual(["maximized", "maximized"]);
  expect([app.named("app-own")!.state, app.named("app-kept")!.state]).toEqual(["normal", "normal"]);
  expect(saved(dir).map((x: any) => [x.options.label, x.options.path, x.state])).toEqual(expect.arrayContaining([["first", "/", "maximized"], ["slow", "/", "maximized"], ["app-kept", "/new", "normal"], ["again", "/other", "normal"]]));
  expect(saved(dir).length).toBe(4);
});

// It can show before: with a splash, or `hiddenUntilReady: false`.
test.each([{ url: "about:blank" }, { url: `${ORIGIN}/__desktop/open` }, { loading: true }])("the main window's page first, then the others, under it: %p", async (blank) => {
  const dir = folder();
  const w = (label: string) => ({ options: { label, path: "/", restore: true }, bounds: { x: 100, y: 100, width: 300, height: 200 }, size: { width: 300, height: 200 - TITLE_BAR }, state: "maximized" });
  writeFileSync(join(dir, "restore-windows.json"), JSON.stringify({ windows: [w("one"), w("two")] }));
  let ready = () => {};
  app = launch(dir, { mainReady: new Promise<void>((resolve) => (ready = resolve)) });
  Object.assign(app.named("main")!, blank);
  const done = app.start();
  await Bun.sleep(30);
  expect(app.created()).toEqual([]);
  Object.assign(app.named("main")!, { url: `${ORIGIN}/`, loading: false });
  ready();
  await done;
  expect([app.named("one")!.state, app.named("two")!.state]).toEqual(["maximized", "maximized"]);
  expect(app.focused()).toBe("main");
});

test("tabsFile: a file for each label, on a disk that ignores case too", () => {
  const labels = ["note:1", "note/1", "note_1", "Note_1", "x".repeat(200), `y${"x".repeat(199)}`, `${"x".repeat(199)}y`, "é", "è"];
  const files = labels.map((label) => tabsFile(label).toLowerCase());
  expect(new Set(files).size).toBe(labels.length);
  for (const file of files) expect(file).toMatch(/^tabs-app\.[a-z0-9_-]{1,40}-[0-9a-f]{1,16}\.json$/);
  expect(tabsFile()).toBe("tabs-app.json");
});

test("onScreen: as it was, or on the nearest screen", () => {
  const areas = [{ x: 0, y: 25, width: 1440, height: 875 }, { x: 1440, y: 0, width: 1920, height: 1080 }];
  const b = { x: 1500, y: 100, width: 800, height: 600 };
  expect(onScreen(b, areas)).toEqual(b);
  expect(onScreen({ ...b, x: -700 }, areas)).toEqual({ ...b, x: -700 }); // 100 px of it: enough to take hold of
  expect(onScreen(b, areas.slice(0, 1))).toEqual({ x: 640, y: 100, width: 800, height: 600 });
  expect(onScreen({ ...b, x: 100, y: -500 }, areas)).toEqual({ ...b, x: 100, y: 25 }); // its title bar out of reach
  expect(onScreen({ x: 4000, y: 0, width: 3000, height: 2000 }, areas)).toEqual({ x: 1440, y: 0, width: 1920, height: 1080 });
  expect(onScreen(b, [])).toEqual(b);
});
