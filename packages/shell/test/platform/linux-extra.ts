// menu.*, shortcuts.*, capture.*, system.* on Linux (native/linux/svc_extra.cc),
// driven with real X11 key events (xdotool) under Xvfb + openbox.
import type { Harness } from "../harness-worker.ts";

const xdotool = (...args: string[]) => {
  const r = Bun.spawnSync(["xdotool", ...args]);
  return { ok: r.exitCode === 0, code: r.exitCode, err: r.stderr.toString().trim() };
};

export default async (t: Harness) => {
  // ── menu: app menu bar
  const menus = [
    { name: "&File", items: [{ label: "Hello", id: "hello", accelerator: "CmdOrCtrl+Shift+H" }, { type: "separator" }, { label: "Check", id: "check", checked: false }, { role: "quit" }] },
    { name: "Edit", items: [{ role: "copy" }, { role: "paste" }] },
  ];
  t.check("menu.setAppMenu", (await t.call("menu", "setAppMenu", { menus })).ok);
  const items = (await t.call("menu", "items")).value;
  t.check("menu.items: the tree", Array.isArray(items) && items.length === 2 && items[0].text === "&File" && items[0].submenu[0].id === "hello" && items[0].submenu[1].separator === true, items);
  const upd = await t.call("menu", "update", { id: "check", checked: true, label: "Checked" });
  const got1 = (await t.call("menu", "get", { id: "check" })).value;
  t.check("menu.update + get", upd.ok && got1?.id === "check" && got1.text === "Checked" && got1.enabled === true && got1.checked === true, got1);
  t.check("menu.update unknown id → invalid_args", (await t.call("menu", "update", { id: "nope" })).error?.code === "invalid_args");
  t.check("menu.insert: what it did, as typed", (await t.call("menu", "insert", { name: "Extra", items: [{ label: "X", id: "x" }], index: 1 })).value?.inserted === true);
  t.check("menu.insert / remove", (await t.call("menu", "insert", { name: "Extra", items: [{ label: "X", id: "x" }], index: 1 })).ok &&
    (await t.call("menu", "items")).value[1].text === "Extra" && (await t.call("menu", "remove", { name: "Extra" })).value.removed === true &&
    (await t.call("menu", "items")).value.length === 2);
  t.check("menu.setAppMenu bad role → invalid_args, menu kept", (await t.call("menu", "setAppMenu", { menus: [{ name: "Bad", items: [{ role: "nope" }] }] })).error?.code === "invalid_args" &&
    (await t.call("menu", "items")).value.length === 2);
  t.check("menu.setAppMenu bad accelerator → invalid_args", (await t.call("menu", "setAppMenu", { menus: [{ name: "Bad", items: [{ label: "y", accelerator: "Hyper+Q" }] }] })).error?.code === "invalid_args");
  // The accelerator fires the item in the focused window.
  await t.call("window", "focus");
  await Bun.sleep(300);
  const action = t.waitEvent("menuAction", 3000);
  const sent = xdotool("key", "--clearmodifiers", "ctrl+shift+h");
  const got = await action;
  t.check("menu accelerator (Ctrl+Shift+H, real key event) → menuAction {id: hello}", got?.id === "hello", { got, sent, active: xdotool("getactivewindow", "getwindowname") });
  // One Ctrl+R: the tab's while <WindowTabs>' menu is there, wherever it is in the bar, the window's otherwise.
  const reloadRole = { name: "Page", items: [{ label: "Reload", role: "reload", accelerator: "CmdOrCtrl+R" }] };
  const tabMenu = { name: "Tab", items: [{ id: "tabs:reload", label: "Reload Tab", accelerator: "CmdOrCtrl+Shift+U" }] };
  await t.call("menu", "setAppMenu", { menus: [reloadRole] });
  await t.call("menu", "insert", tabMenu);
  await t.call("menu", "update", { id: "tabs:reload", accelerator: "CmdOrCtrl+R" });
  await t.page("window.__same = true; return 1");
  const reload = t.waitEvent("menuAction", 3000);
  xdotool("key", "--clearmodifiers", "ctrl+r");
  const asked = await reload;
  t.check("Ctrl+R with a Tab menu → menuAction {id: tabs:reload}, the window stays", asked?.id === "tabs:reload" && (await t.page("return window.__same === true")) === true, asked);
  await t.call("menu", "remove", { name: "Tab" });
  xdotool("key", "--clearmodifiers", "ctrl+r");
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) {
    await t.sleep(100);
    gone = (await t.page("return window.__same === true").catch(() => true)) === false;
  }
  t.check("... without it, the window reloads", gone);
  // Ctrl+W: the tab's in a window whose page has <WindowTabs>, the window's in one that hasn't.
  const windowRoles = { name: "Page", items: [{ label: "Close", role: "close", accelerator: "CmdOrCtrl+W" }, ...reloadRole.items] };
  const both = { name: "Tab", items: [{ id: "tabs:close", label: "Close Tab", accelerator: "CmdOrCtrl+W" }, { id: "tabs:reload", label: "Reload Tab", accelerator: "CmdOrCtrl+R" }] };
  const press = async (keys: string) => {
    const action = t.waitEvent("menuAction", 700);
    xdotool("key", "--clearmodifiers", keys);
    return ((await action)?.id ?? null) as string | null;
  };
  const windows = async () => ((await t.call("window", "list")).value as unknown[]).length;
  const plain = async () => {
    const made = (await t.call("window", "create", { label: "plain", path: "/?plain", width: 300, height: 200 })).value.windowId as number;
    const inIt = async (code: string) => (await t.call("webview", "executeJavaScript", { windowId: made, code })).value;
    for (let i = 0; i < 40 && (await inIt("document.readyState === 'complete' && !!window.pcall")) !== true; i++) await t.sleep(100);
    await t.call("window", "focus", { windowId: made });
    await t.sleep(400);
    return inIt;
  };
  for (let i = 0; i < 40 && (await t.page("return !!window.pcall").catch(() => false)) !== true; i++) await t.sleep(100);
  await t.call("menu", "setAppMenu", { menus: [windowRoles] });
  await t.pageCall("menu", "insert", { ...both, tabs: true });
  const given = (await t.call("menu", "getAppMenu")).value;
  t.check("getAppMenu: the menu as it was given", Bun.deepEquals(given, [windowRoles, both]), given);
  t.check("Ctrl+W and Ctrl+R in a window with tabs: the tab's", (await press("ctrl+w")) === "tabs:close" && (await press("ctrl+r")) === "tabs:reload" && (await windows()) === 1);
  const inPlain = await plain();
  await inPlain("(window.__same = true)");
  t.check("... in one without: the window's, it reloads", (await press("ctrl+r")) === null && (await inPlain("window.__same === true")) !== true);
  await t.sleep(500);
  const none = await press("ctrl+w");
  await t.sleep(300);
  t.check("... and closes", none === null && (await windows()) === 1, { none, windows: await windows() });
  const withTabs = await plain();
  await withTabs(`pcall('menu', 'insert', { ...${JSON.stringify(both)}, tabs: true }).then(() => 1)`);
  await t.sleep(300);
  t.check("... Ctrl+Shift+W closes one with tabs", (await press("ctrl+w")) === "tabs:close" && (await windows()) === 2 && (await press("ctrl+shift+w")) === null && (await windows()) === 1, await windows());
  await t.call("window", "focus");
  await t.sleep(300);
  await t.pageCall("menu", "insert", { name: "Tab", tabs: false });
  await t.page("window.__same = true; return 1");
  t.check("... <WindowTabs> gone from the page: Ctrl+R is the window's again", (await press("ctrl+r")) === null && (await t.page("return window.__same === true").catch(() => true)) !== true);
  for (let i = 0; i < 40 && (await t.page("return !!window.pcall").catch(() => false)) !== true; i++) await t.sleep(100);
  await t.pageCall("menu", "insert", { ...both, tabs: true });
  const had = await press("ctrl+r");
  await t.page("setTimeout(() => location.reload(), 50); return 1");
  await t.sleep(1000);
  for (let i = 0; i < 40 && (await t.page("return !!window.pcall").catch(() => false)) !== true; i++) await t.sleep(100);
  await t.page("window.__same = true; return 1");
  t.check("... so it is once another page took its place", had === "tabs:reload" && (await press("ctrl+r")) === null && (await t.page("return window.__same === true").catch(() => true)) !== true, had);
  for (let i = 0; i < 40 && (await t.page("return !!window.pcall").catch(() => false)) !== true; i++) await t.sleep(100);
  t.check("menu.addRecentDocument", (await t.call("menu", "addRecentDocument", { path: "/etc/hostname" })).ok);
  // A real popup under a real pointer: a click picks from it, unless closePopup took it down first.
  await t.page("document.body.style.cssText = 'margin:0;height:100vh'; return 1");
  const winId = Bun.spawnSync(["xdotool", "search", "--onlyvisible", "--name", "^platform harness$"]).stdout.toString().trim().split("\n").pop()!;
  const at = Object.fromEntries(Bun.spawnSync(["xdotool", "getwindowgeometry", "--shell", winId]).stdout.toString().trim().split("\n").map((l) => l.split("="))) as Record<string, string>;
  const inMenu = [String(Number(at.X) + 60), String(Number(at.Y) + 70)];
  const popupItems = [{ label: "Picked", id: "picked" }];
  xdotool("mousemove", ...inMenu);
  let popup = t.call("menu", "popup", { items: popupItems, x: 50, y: 50 });
  await t.sleep(400);
  const picked = t.waitEvent("menuAction", 2000);
  xdotool("click", "1");
  t.check("menu.popup: a real click picks its item", (await picked)?.id === "picked");
  t.check("… {dismissed: true}", (await popup).value?.dismissed === true);
  popup = t.call("menu", "popup", { items: popupItems, x: 50, y: 50, id: "mine" });
  await t.sleep(400);
  t.check("menu.closePopup: another id doesn't touch it", (await t.call("menu", "closePopup", { id: "other" })).value === null && (await Promise.race([popup.then(() => true), t.sleep(200).then(() => false)])) === false);
  t.check("menu.closePopup → null", (await t.call("menu", "closePopup", { id: "mine" })).value === null);
  t.check("… the menu is down: its popup call answers", (await popup).value?.dismissed === true);
  const nothing = t.waitEvent("menuAction", 700);
  xdotool("click", "1");
  t.check("… and a click where it was picks nothing", (await nothing) === null);
  t.check("menu.closePopup with none open: nothing to do", (await t.call("menu", "closePopup")).ok);
  t.check("menu.popup bad items → invalid_args", (await t.call("menu", "popup", { items: [{ role: "nope" }] })).error?.code === "invalid_args");
  t.check("menu.setAppMenu null → no menu bar", (await t.call("menu", "setAppMenu", { menus: null })).ok && (await t.call("menu", "items")).value.length === 0);

  // ── shortcuts: global hotkeys (XGrabKey), real key events
  const reg = await t.call("shortcuts", "register", { accelerator: "CmdOrCtrl+Shift+F9", id: "k" });
  t.check("shortcuts.register → {id}", reg.ok && reg.value.id === "k", reg);
  t.check("shortcuts.isRegistered", (await t.call("shortcuts", "isRegistered", { id: "k" })).value === true);
  t.check("shortcuts.register duplicate id → invalid_args", (await t.call("shortcuts", "register", { accelerator: "Ctrl+Alt+F10", id: "k" })).error?.code === "invalid_args");
  t.check("shortcuts.register bad accelerator → invalid_args", (await t.call("shortcuts", "register", { accelerator: "Ctrl+Nope" })).error?.code === "invalid_args");
  const pressed = t.waitEvent("shortcutPressed", 3000);
  const released = t.waitEvent("shortcutReleased", 3000);
  const sent2 = xdotool("key", "--clearmodifiers", "ctrl+shift+F9");
  const p = await pressed;
  t.check("global hotkey (xdotool Ctrl+Shift+F9) → shortcutPressed {id}", p?.id === "k", { p, sent2, display: process.env.DISPLAY });
  t.check("… and shortcutReleased", (await released)?.id === "k");
  t.check("shortcuts.unregister", (await t.call("shortcuts", "unregister", { id: "k" })).value.unregistered === true &&
    (await t.call("shortcuts", "isRegistered", { id: "k" })).value === false);
  await t.call("shortcuts", "register", { accelerator: "Super+Space", id: "a" });
  await t.call("shortcuts", "register", { accelerator: "CmdOrCtrl+Shift+F12", id: "b" });
  t.check("shortcuts.unregisterAll → {unregistered: 2}", (await t.call("shortcuts", "unregisterAll")).value.unregistered === 2);

  // ── capture (X11)
  t.check("capture.isSupported", (await t.call("capture", "isSupported")).value.supported === true);
  const sources = (await t.call("capture", "getSources")).value as any[];
  const display = sources.find((s) => s.type === "display");
  const win = sources.find((s) => s.type === "window");
  t.check("capture.getSources: a display (1920×1080 Xvfb) and windows", display?.resolution.width === 1920 && display.isMain === true && !!win, sources.slice(0, 3));
  const shot = await t.call("capture", "captureSource", { id: display.id, type: "display" });
  t.check("capture.captureSource display → PNG", shot.ok && shot.value.width === 1920 && shot.value.pngBase64.startsWith("iVBORw0KGgo"), { w: shot.value?.width, err: shot.error });
  const wshot = await t.call("capture", "captureSource", { id: win.id, type: "window" });
  t.check("capture.captureSource window → PNG", wshot.ok && wshot.value.width > 0 && wshot.value.pngBase64.startsWith("iVBORw0KGgo"), wshot.error);
  t.check("capture.captureSource without id → invalid_args", (await t.call("capture", "captureSource", {})).error?.code === "invalid_args");

  // ── system
  const info = (await t.call("system", "info")).value;
  t.check("system.info", info.os === "linux" && info.family === "unix" && info.session === "x11" && typeof info.arch === "string", info);
  t.check("system.getKeyboardLayout", typeof (await t.call("system", "getKeyboardLayout")).value.name === "string");
  const accent = await t.call("system", "getAccentColor");
  t.check("system.getAccentColor → rgba (Adwaita selection color)", accent.ok && accent.value.b > accent.value.r, accent);
  const a11y = (await t.call("system", "getAccessibility")).value;
  t.check("system.getAccessibility: the defaults here", a11y.reduceMotion === false && a11y.highContrast === false && a11y.differentiateWithoutColor === false && a11y.reduceTransparency === false, a11y);
  // The real settings a desktop writes, in a process of their own: GTK reads them once.
  const harness = new URL("../harness.ts", import.meta.url).pathname, helper = new URL("./_a11y.ts", import.meta.url).pathname;
  const settingsIn = async (env: Record<string, string>) => {
    const proc = Bun.spawn([process.execPath, harness, helper], { env: { ...process.env, ...env }, stdout: "pipe", stderr: "ignore" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return JSON.parse(out.split("\n").find((l) => l.startsWith("A11Y "))?.slice(5) ?? "{}");
  };
  const config = "/tmp/kitop-a11y-config";
  await Bun.write(`${config}/gtk-3.0/settings.ini`, "[Settings]\ngtk-enable-animations=0\ngtk-theme-name=HighContrast\n");
  const fromIni = await settingsIn({ XDG_CONFIG_HOME: config });
  t.check("gtk-enable-animations off: reduceMotion", fromIni.reduceMotion === true, fromIni);
  t.check("… as the page's prefers-reduced-motion says", fromIni.media === true, fromIni);
  t.check("a high-contrast GTK theme: highContrast", fromIni.highContrast === true, fromIni);
  t.check("GTK_THEME high-contrast: highContrast", (await settingsIn({ GTK_THEME: "HighContrast" })).highContrast === true);
  const keyfile = { GSETTINGS_BACKEND: "keyfile", XDG_CONFIG_HOME: "/tmp/kitop-a11y-gsettings" };
  Bun.spawnSync(["gsettings", "set", "org.gnome.desktop.a11y.interface", "high-contrast", "true"], { env: { ...process.env, ...keyfile } });
  t.check("GNOME's high-contrast switch, its theme name unchanged: highContrast", (await settingsIn(keyfile)).highContrast === true);
  t.check("system.checkPermission screenRecording (X11) → granted", (await t.call("system", "checkPermission", { name: "screenRecording" })).value.status === "granted");
};
