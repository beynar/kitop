// An element of a page, full screen: of the window's own page, of a view under other views, and what
// the app does to its window and views meanwhile. Then two-finger zoom, where there is one, and what
// has windows come back where they were. On Windows: examples/notes/tests/windows-page.test.ts.
import { mkdirSync } from "node:fs";
import { deliverPlatformEvent, initPlatformForTests } from "../../src/platform/bus.ts";
import { windowState } from "../../src/platform/windowState.ts";
import type { Harness } from "../harness-worker.ts";

const enter = `(() => { document.getElementById('full')?.remove(); const el = document.createElement('div'); el.id = 'full'; el.style.background = 'navy'; document.body.append(el);
  return Promise.race([el.requestFullscreen().then(() => 'in', (e) => e + ' ' + JSON.stringify({ enabled: document.fullscreenEnabled, active: navigator.userActivation?.isActive, seen: document.visibilityState, focus: document.hasFocus() })), new Promise((r) => setTimeout(r, 6000, 'no answer'))]); })()`;
const state = `({ full: !!document.fullscreenElement, width: innerWidth, height: innerHeight, sw: screen.width, sh: screen.height, at: document.getElementById('full')?.getBoundingClientRect().toJSON() })`;
type State = { full: boolean; width: number; height: number; sw: number; sh: number; at?: { x: number; y: number; width: number; height: number } };

export default async (t: Pick<Harness, "call" | "waitEvent" | "check" | "sleep">) => {
  const mac = process.platform === "darwin";
  const inWindow = async <T>(code: string, windowId = 0) => (await t.call("webview", "executeJavaScript", { windowId, code })).value as T;
  const inView = async <T>(id: string, code: string) => (await t.call("view", "executeJavaScript", { id, code })).value as T;
  const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 6000): Promise<T> => {
    let v = await read();
    for (const end = Date.now() + ms; !ok(v) && Date.now() < end; await t.sleep(50)) v = await read();
    return v;
  };
  const covers = (s: State) => s.full && s.width === s.sw && s.height === s.sh && s.at?.x === 0 && s.at.y === 0 && s.at.width === s.sw && s.at.height === s.sh;
  /** Asks for it, and looks until the element has the whole screen. */
  const enters = async (name: string, run: (code: string) => Promise<unknown>, focus: [string, string, object] = ["view", "focusPage", { windowId: 0 }]) => {
    if (process.platform === "win32") { // Chromium grants it to the page with the keyboard: where the user pressed
      await t.call("window", "focus", { windowId: 0 });
      await t.call(focus[0], focus[1], focus[2] as Record<string, unknown>);
      await until(() => run(`document.hasFocus()`), Boolean, 2000);
    }
    if (mac) await t.sleep(500); // WebKit isn't done yet with the one that just left (shipping/limitations)
    const asked = await run(enter);
    const s = (asked === "in" ? await until(() => run(state) as Promise<State>, covers) : null);
    t.check(name, !!s && covers(s), { asked, s });
  };
  const bounds = async (id: string) => (await t.call("view", "getBounds", { id })).value;
  const windowSize = async () => (await t.call("window", "getBounds", { windowId: 0 })).value.bounds;
  const same = (a: any, b: any) => (["x", "y", "width", "height"] as const).every((k) => Math.abs(a[k] - b[k]) < 2);
  await t.call("window", "show", { windowId: 0 });
  await t.sleep(300);

  // ---- the window's own page, under a view ----------------------------------------
  const place = { x: 10, y: 20, width: 200, height: 150 };
  const loaded = t.waitEvent("viewLoaded", 6000);
  await t.call("view", "create", { id: "side", route: "/?in=view", bounds: place });
  await loaded;
  const before = await windowSize();
  const inner = await inWindow<State>(state);
  await enters("the element has the whole screen", inWindow);
  let s: State;
  // Nothing of the app's is over it: a point where the view was gets the element.
  t.check("the view over the page isn't over the element", (await inWindow(`document.elementFromPoint(60, 60)?.id`)) === "full");
  t.check("… and its bounds are still its own", same(await bounds("side"), place), await bounds("side"));
  await inWindow(`document.exitFullscreen().then(() => 1)`);
  s = await until(() => inWindow<State>(state), (x) => !x.full && x.width === inner.width && x.height === inner.height);
  t.check("exitFullscreen: the page is back in its window", !s.full && s.width === inner.width && s.height === inner.height, { s, inner });
  const after = await until(windowSize, (b) => same(b, before));
  t.check("… which is as it was", same(after, before), { before, after });
  t.check("… and not full screen", (await t.call("window", "isFullscreen", { windowId: 0 })).value === false);

  // ---- a view, above another -------------------------------------------------------
  const loaded2 = t.waitEvent("viewLoaded", 6000);
  await t.call("view", "create", { id: "zz", route: "/?in=other", bounds: { x: 0, y: 0, width: 300, height: 300 } });
  await loaded2;
  await enters("a view's element has the whole screen", (code) => inView("side", code), ["view", "focus", { id: "side" }]);
  const moved = { x: 30, y: 40, width: 220, height: 160 };
  await t.call("view", "setBounds", { id: "side", ...moved });
  t.check("setBounds meanwhile: for once it's back", same(await bounds("side"), moved) && covers(await inView<State>("side", state)), await bounds("side"));
  await inView("side", `document.exitFullscreen().then(() => 1)`);
  s = await until(() => inView<State>("side", state), (x) => !x.full && x.width === 220 && x.height === 160);
  t.check("… and then the view is there", !s.full && s.width === 220 && s.height === 160 && same(await bounds("side"), moved), s);
  await until(windowSize, (b) => same(b, before));

  // ---- what ends it ------------------------------------------------------------------
  await enters("again", (code) => inView("side", code), ["view", "focus", { id: "side" }]);
  await t.call("view", "hide", { id: "side" });
  await until(windowSize, (b) => same(b, before));
  t.check("hide: the window is back", same(await windowSize(), before) && (await t.call("window", "isFullscreen", { windowId: 0 })).value === false, await windowSize());
  t.check("… the view hidden", (await until(async () => (await t.call("view", "getInfo", { id: "side" })).value, (i) => i.hidden)).hidden === true);
  await t.call("view", "show", { id: "side" });
  s = await until(() => inView<State>("side", state), (x) => !x.full && x.width === 220);
  t.check("… and shown again, in its place", !s.full && s.width === 220 && same(await bounds("side"), moved), s);

  await enters("once more", (code) => inView("side", code), ["view", "focus", { id: "side" }]);
  t.check("destroy", (await t.call("view", "destroy", { id: "side" })).ok);
  await until(windowSize, (b) => same(b, before));
  t.check("… the window is back", same(await windowSize(), before) && (await t.call("window", "isFullscreen", { windowId: 0 })).value === false, await windowSize());
  const left = { width: (await inView<State>("zz", state)).width, page: await until(() => inWindow(`document.visibilityState`), (v) => v === "visible") };
  t.check("… and the other view where it was", left.width === 300 && left.page === "visible", left);
  await t.call("view", "destroy", { id: "zz" });

  await enters("the window's page, once more", inWindow);
  await t.call("window", "hide", { windowId: 0 });
  const unseen = await until(async () => (await t.call("window", "isVisible", { windowId: 0 })).value, (v) => v === false);
  t.check("the window hides: nothing is left on screen", unseen === false, unseen);
  s = await until(() => inWindow<State>(state), (x) => !x.full);
  t.check("… and the page is told", !s.full, s);
  await t.call("window", "show", { windowId: 0 });
  const shown = await until(windowSize, (b) => same(b, before));
  s = await until(() => inWindow<State>(state), (x) => x.width === inner.width);
  t.check("… shown again, it is a window", same(shown, before) && (await t.call("window", "isFullscreen", { windowId: 0 })).value === false && s.width === inner.width, { shown, before, s });

  const w = await t.call("window", "create", { label: "second", path: "/", width: 400, height: 300 });
  const second = w.value.windowId;
  await until(() => inWindow<string>("document.readyState", second), (r) => r === "complete");
  await t.sleep(500);
  await enters("another window's page", (code) => inWindow(code, second), ["window", "focus", { windowId: second }]);
  await t.call("window", "close", { windowId: second });
  const rows = await until(async () => (await t.call("window", "list")).value as any[], (l) => l.length === 1);
  t.check("close: it goes, full screen or not", rows.length === 1, rows);
  t.check("… and the first is fine", (await inWindow("1 + 1")) === 2 && same(await windowSize(), before));

  // ---- already full screen: it stays --------------------------------------------------
  if (!mac) {
    await t.call("window", "setFullscreen", { windowId: 0, fullscreen: true });
    await until(async () => (await t.call("window", "isFullscreen", { windowId: 0 })).value, Boolean);
    await enters("in a window already full screen", inWindow);
    await inWindow(`document.exitFullscreen().then(() => 1)`);
    await until(() => inWindow<State>(state), (x) => !x.full);
    await t.sleep(700);
    t.check("… which it still is after", (await t.call("window", "isFullscreen", { windowId: 0 })).value === true);
    await t.call("window", "setFullscreen", { windowId: 0, fullscreen: false });
    await until(windowSize, (b) => same(b, before));
    // The app takes its window out of full screen: the element goes with it.
    await enters("out by the window", inWindow);
    await t.call("window", "setFullscreen", { windowId: 0, fullscreen: false });
    s = await until(() => inWindow<State>(state), (x) => !x.full && x.width === inner.width);
    t.check("… the page is told", !s.full && s.width === inner.width, s);
  }

  // ---- pinch zoom -------------------------------------------------------------------------
  if (process.platform === "linux") t.check("setPinchZoom: unsupported", (await t.call("webview", "setPinchZoom", { windowId: 0, enabled: true })).error?.code === "unsupported");
  else {
    t.check("setPinchZoom", (await t.call("webview", "setPinchZoom", { windowId: 0, enabled: true })).ok && (await t.call("webview", "setPinchZoom", { windowId: 0, enabled: false })).ok);
    t.check("setPinchZoom: not a boolean → invalid_args", (await t.call("webview", "setPinchZoom", { windowId: 0 })).error?.code === "invalid_args");
  }

  // ---- windows opened again at the next launch ------------------------------------------------
  t.check("restore needs a label", (await t.call("window", "create", { restore: true })).error?.code === "invalid_args");
  const asked = t.waitEvent("windowToRestore", 3000);
  const kept = await t.call("window", "create", { label: "kept", path: "/?kept", restore: true, focus: false, width: 300, height: 200 });
  const wanted = await asked;
  t.check("restore: the server is told, with the options", wanted?.label === "kept" && wanted.path === "/?kept" && wanted.width === 300, wanted);
  const row = ((await t.call("window", "list")).value as any[]).find((x) => x.label === "kept");
  t.check("… and the window says so", row?.restore === true && ((await t.call("window", "list")).value as any[]).find((x) => x.windowId === 0).restore === false, row);
  await until(async () => ((await t.call("window", "list")).value as any[]).find((x) => x.label === "kept")?.visible, Boolean);
  await t.sleep(300);
  t.check("focus: false leaves the keyboard where it was", (await t.call("window", "isFocused", { windowId: kept.value.windowId })).value === false);
  await t.call("window", "close", { windowId: kept.value.windowId });

  // ---- host.windowState: with a title bar, which getBounds counts and setSize doesn't ---------------
  initPlatformForTests({
    platformCall(request) {
      const { id, service, op, args } = JSON.parse(request);
      void t.call(service, op, args).then((r) => deliverPlatformEvent("platformResult", { ...r, id }));
      return JSON.stringify({ pending: true });
    },
  });
  mkdirSync((await t.call("app", "getPath", { name: "userData" })).value, { recursive: true }); // as the app's server does at launch
  await t.call("window", "setTitleBarStyle", { windowId: 0, style: "default" });
  await t.call("window", "setBounds", { windowId: 0, x: 60, y: 70, width: 620, height: 500 });
  const put = await until(windowSize, (b) => same(b, { x: 60, y: 70, width: 620, height: 500 }));
  await windowState.save();
  await t.call("window", "setBounds", { windowId: 0, x: 200, y: 150, width: 700, height: 560 });
  await until(windowSize, (b) => !same(b, put));
  await windowState.restore();
  const back = await until(windowSize, (b) => same(b, put));
  t.check("windowState: back where it was, as large as it was", same(back, put), { put, back });
};
