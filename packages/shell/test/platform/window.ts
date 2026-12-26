import type { Harness } from "../harness-worker.ts";

const near = (a: number, b: number) => Math.abs(a - b) <= 2;

export default async (t: Harness) => {
  const list = await t.call("window", "list");
  t.check("list has primary as windowId 0", list.ok && list.value[0]?.windowId === 0 && list.value[0].label === "main", list.value);
  t.check("get by label", (await t.call("window", "get", { label: "main" })).value?.windowId === 0);
  t.check("get unknown → null", (await t.call("window", "get", { label: "zzz" })).value === null);

  t.check("setTitle/getTitle", (await t.call("window", "setTitle", { title: "Hi ✓" })).ok && (await t.call("window", "getTitle")).value === "Hi ✓");
  t.check("setBounds", (await t.call("window", "setBounds", { x: 120, y: 140, width: 700, height: 450 })).ok);
  await t.sleep(50);
  const b = (await t.call("window", "getBounds")).value;
  t.check("getBounds roundtrip (top-left)", near(b.bounds.x, 120) && near(b.bounds.y, 140) && near(b.bounds.width, 700) && near(b.bounds.height, 450) && b.state === "normal", b);
  t.check("boundsChanged event fired", (t.events.get("boundsChanged") ?? []).length > 0);
  t.check("setSize (content)", (await t.call("window", "setSize", { width: 640, height: 400 })).ok);
  const s = (await t.call("window", "getSize")).value;
  t.check("getSize roundtrip", near(s.width, 640) && near(s.height, 400), s);
  const outer = (await t.call("window", "outerSize")).value;
  t.check("outerSize ≥ innerSize", outer.height >= s.height, { outer, s });
  t.check("setPosition", (await t.call("window", "setPosition", { x: 200, y: 160 })).ok);
  const p = (await t.call("window", "getPosition")).value;
  t.check("getPosition roundtrip", near(p.x, 200) && near(p.y, 160), p);
  t.check("innerPosition below outer (titlebar)", (await t.call("window", "innerPosition")).value.y > p.y);
  t.check("center", (await t.call("window", "center")).ok);
  t.check("positionTo cursorTopLeft", (await t.call("window", "positionTo", { preset: "cursorTopLeft" })).ok);
  t.check("positionTo trayCenter w/o tray → unavailable", (await t.call("window", "positionTo", { preset: "trayCenter" })).error?.code === "unavailable");
  t.check("positionTo bad → invalid_args", (await t.call("window", "positionTo", { preset: "x" })).error?.code === "invalid_args");
  t.check("setMinSize", (await t.call("window", "setMinSize", { width: 300, height: 200 })).ok);
  t.check("setMaxSize", (await t.call("window", "setMaxSize", { width: 1600, height: 1200 })).ok);
  t.check("setMaxSize clear", (await t.call("window", "setMaxSize", { width: 0, height: 0 })).ok);
  t.check("getScaleFactor", (await t.call("window", "getScaleFactor")).value >= 1);
  const ctl = (await t.call("window", "controlsArea")).value;
  t.check("controlsArea traffic lights on the left", ctl && ctl.side === "left" && ctl.buttons.close?.visible && ctl.x < 40, ctl);

  t.check("maximize", (await t.call("window", "maximize")).value?.maximized === true);
  t.check("isMaximized", (await t.call("window", "isMaximized")).value === true);
  t.check("getBounds state maximized", (await t.call("window", "getBounds")).value.state === "maximized");
  t.check("unmaximize", (await t.call("window", "unmaximize")).value?.maximized === false);
  t.check("toggleMaximize ×2", (await t.call("window", "toggleMaximize")).value.maximized === true && (await t.call("window", "toggleMaximize")).value.maximized === false);

  t.check("minimize", (await t.call("window", "minimize")).ok);
  await t.sleep(700);
  t.check("isMinimized", (await t.call("window", "isMinimized")).value?.minimized === true);
  t.check("unminimize", (await t.call("window", "unminimize")).ok);
  await t.sleep(700);
  t.check("isMinimized false", (await t.call("window", "isMinimized")).value?.minimized === false);

  t.check("setOpacity/getOpacity", (await t.call("window", "setOpacity", { opacity: 0.5 })).ok && near((await t.call("window", "getOpacity")).value.opacity * 100, 50));
  await t.call("window", "setOpacity", { opacity: 1 });
  for (const [set, get, key] of [["setResizable", "isResizable", "resizable"], ["setClosable", "isClosable", "closable"], ["setMinimizable", "isMinimizable", "minimizable"], ["setMaximizable", "isMaximizable", "maximizable"], ["setIgnoresMouseEvents", "ignoresMouseEvents", "ignored"]] as const) {
    const on = !(key === "ignored" || key === "contentProtected");
    await t.call("window", set, { enabled: !on });
    const flipped = (await t.call("window", get)).value[key] === !on;
    await t.call("window", set, { enabled: on });
    t.check(`${set}/${get} roundtrip`, flipped && (await t.call("window", get)).value[key] === on);
  }
  t.check("setContentProtected on", (await t.call("window", "setContentProtected", { enabled: true })).ok && (await t.call("window", "isContentProtected")).value.contentProtected === true);
  const unprotect = await t.call("window", "setContentProtected", { enabled: false });
  t.check("setContentProtected off → ok or honest unsupported (macOS 26 keeps it)", unprotect.ok || unprotect.error?.code === "unsupported", unprotect);
  t.check("setDocumentEdited/isDocumentEdited", (await t.call("window", "setDocumentEdited", { edited: true })).ok && (await t.call("window", "isDocumentEdited")).value.edited === true);
  await t.call("window", "setDocumentEdited", { edited: false });
  for (const style of ["transparent", "hidden", "hiddenInset", "default"]) t.check(`setTitleBarStyle ${style}`, (await t.call("window", "setTitleBarStyle", { style })).ok);
  for (const theme of ["dark", "light", "system"]) t.check(`setTheme ${theme}`, (await t.call("window", "setTheme", { theme })).ok);
  for (const op of ["setAlwaysOnTop", "setHasShadow", "setMovable", "setMovableByWindowBackground", "setVisibleOnAllWorkspaces"]) {
    t.check(`${op} on/off`, (await t.call("window", op, { enabled: op !== "setHasShadow" && op !== "setMovable" })).ok && (await t.call("window", op, { enabled: op === "setHasShadow" || op === "setMovable" })).ok);
  }
  // Levels: over the menu bar, and back.
  const levels: Record<string, number> = { floating: 3, statusBar: 25, popUpMenu: 101, screenSaver: 1000 };
  for (const [level, value] of Object.entries(levels))
    t.check(`setAlwaysOnTop level ${level}`, (await t.call("window", "setAlwaysOnTop", { enabled: true, level })).ok && (await t.call("window", "getLevel")).value === value && (await t.call("window", "isAlwaysOnTop")).value === true);
  t.check("setAlwaysOnTop off: normal level", (await t.call("window", "setAlwaysOnTop", { enabled: false, level: "statusBar" })).ok && (await t.call("window", "getLevel")).value === 0);
  t.check("unknown level → invalid_args", (await t.call("window", "setAlwaysOnTop", { enabled: true, level: "sky" })).error?.code === "invalid_args");
  // Creation options the window keeps: no frame, a fixed size, over the menu bar, where it was put.
  const bare = await t.call("window", "create", { path: "/", label: "bare", decorations: false, resizable: false, minimizable: false, transparent: true, alwaysOnTop: "statusBar", x: 300, y: 0, width: 240, height: 60, focus: false });
  if (bare.ok) {
    const id = bare.value.windowId;
    await t.sleep(300);
    t.check("create decorations:false → no title bar", (await t.call("window", "hasDecorations", { windowId: id })).value === false);
    t.check("create resizable:false → not resizable", (await t.call("window", "isResizable", { windowId: id })).value?.resizable === false);
    t.check("create minimizable:false → not minimizable", (await t.call("window", "isMinimizable", { windowId: id })).value?.minimizable === false);
    t.check("create alwaysOnTop statusBar → level 25", (await t.call("window", "getLevel", { windowId: id })).value === 25);
    const b = (await t.call("window", "getBounds", { windowId: id })).value?.bounds;
    t.check("create at y 0: over the menu bar, not pushed under it, at its size", b?.y === 0 && b?.x === 300 && b?.width === 240 && b?.height === 60, b);
    const closed = await t.call("window", "close", { windowId: id });
    let left = 0;
    for (let i = 0; i < 20; i++) {
      left = (await t.call("window", "list")).value.length;
      if (left === 1) break;
      await t.sleep(100);
    }
    t.check("the frameless window closes (only the main one left)", closed.ok && left === 1, { closed, left });
  } else t.check("create a frameless window", false, bare);
  t.check("windows.create alwaysOnTop: unknown level → invalid_args", (await t.call("window", "create", { path: "/", alwaysOnTop: "sky", visible: false })).error?.code === "invalid_args");

  // Anchors: kept at a place, placed again when it resizes or its target moves, let go when moved.
  const displays = (await t.call("screen", "getAllDisplays")).value as any[];
  const primary = displays.find((d) => d.isPrimary) ?? displays[0];
  const notched = displays.find((d) => d.notch) ?? primary;
  const notchCenter = notched.notch ? notched.notch.x + notched.notch.width / 2 : primary.bounds.x + primary.bounds.width / 2;
  const island = await t.call("window", "create", {
    path: "/", label: "island", anchor: "notch", decorations: false, resizable: false, transparent: true, width: 300, height: 60, focus: false,
    hasShadow: false, ignoresMouseEvents: true, visibleOnAllWorkspaces: true,
  });
  if (island.ok) {
    const id = island.value.windowId;
    await t.sleep(300);
    const bounds = async () => (await t.call("window", "getBounds", { windowId: id })).value?.bounds;
    let b = await bounds();
    t.check("anchor notch: centered on the notch, from the top edge", near(b?.x + b?.width / 2, notchCenter) && b?.y === notched.bounds.y && b?.width === 300, { b, notchCenter });
    t.check("anchor notch: over the menu bar unless told (level 25)", (await t.call("window", "getLevel", { windowId: id })).value === 25);
    t.check("getInfo has the anchor", (await t.call("window", "getInfo", { windowId: id })).value?.anchor === "notch");
    t.check("create hasShadow:false", (await t.call("window", "hasShadow", { windowId: id })).value === false);
    t.check("create ignoresMouseEvents:true", (await t.call("window", "ignoresMouseEvents", { windowId: id })).value?.ignored === true);
    t.check("create visibleOnAllWorkspaces:true", (await t.call("window", "isVisibleOnAllWorkspaces", { windowId: id })).value === true);
    await t.call("window", "setSize", { width: 420, height: 80, windowId: id });
    b = await bounds();
    t.check("resized, it grows from its anchor (still centered)", near(b?.x + b?.width / 2, notchCenter) && b?.width === 420 && b?.y === notched.bounds.y, b);
    const corner = await t.call("window", "setAnchor", { anchor: { to: "display", at: "bottomRight", display: "primary", margin: 10 }, windowId: id });
    b = await bounds();
    const wa = primary.workArea;
    t.check("setAnchor display bottomRight: in the work area's corner", corner.ok && near(b?.x, wa.x + wa.width - 420 - 10) && near(b?.y, wa.y + wa.height - 80 - 10), { corner, b, wa });
    const main = (await t.call("window", "getBounds", { windowId: 0 })).value.bounds;
    const inside = await t.call("window", "setAnchor", { anchor: { to: "window", windowId: 0, at: "topLeft", margin: 10 }, windowId: id });
    b = await bounds();
    t.check("setAnchor window at topLeft: inside the main window", inside.ok && near(b?.x, main.x + 10) && near(b?.y, main.y + 10), { inside, b, main });
    await t.call("window", "setPosition", { x: main.x + 40, y: main.y + 30, windowId: 0 });
    await t.sleep(100);
    const moved = (await t.call("window", "getBounds", { windowId: 0 })).value.bounds;
    b = await bounds();
    t.check("the main window moves: the anchored one follows", near(b?.x, moved.x + 10) && near(b?.y, moved.y + 10), { b, moved });
    await t.call("window", "setPosition", { x: main.x, y: main.y, windowId: 0 });
    t.check("anchored to itself → invalid_args", (await t.call("window", "setAnchor", { anchor: { to: "window", windowId: id }, windowId: id })).error?.code === "invalid_args");
    t.check("anchored to a window that isn't there → unavailable", (await t.call("window", "setAnchor", { anchor: { to: "window", windowId: 999 }, windowId: id })).error?.code === "unavailable");
    t.check("unknown anchor → invalid_args", (await t.call("window", "setAnchor", { anchor: "nowhere", windowId: id })).error?.code === "invalid_args");
    t.check("an anchor that fails keeps the one before", (await t.call("window", "getInfo", { windowId: id })).value?.anchor?.to === "window");
    await t.call("window", "setPosition", { x: 200, y: 200, windowId: id });
    t.check("setPosition lets the anchor go", (await t.call("window", "getInfo", { windowId: id })).value?.anchor === null);
    t.check("setAnchor null", (await t.call("window", "setAnchor", { anchor: "center", windowId: id })).ok && (await t.call("window", "setAnchor", { anchor: null, windowId: id })).ok &&
      (await t.call("window", "getInfo", { windowId: id })).value?.anchor === null);
    await t.call("window", "close", { windowId: id });
    for (let i = 0; i < 20 && (await t.call("window", "list")).value.length > 1; i++) await t.sleep(100);
  } else t.check("create a window anchored to the notch", false, island);
  t.check("windows.create anchor: unknown → invalid_args", (await t.call("window", "create", { path: "/", anchor: { to: "moon" }, visible: false })).error?.code === "invalid_args");
  t.check("invalidateShadow", (await t.call("window", "invalidateShadow")).ok);
  const named = await t.call("window", "setRepresentedFilename", { path: "/etc/hosts" });
  const unnamed = await t.call("window", "setRepresentedFilename", { path: null });
  t.check("setRepresentedFilename", named.ok && unnamed.ok, { named, unnamed });
  t.check("setSimpleFullscreen on/off", (await t.call("window", "setSimpleFullscreen", { enabled: true })).ok && (await t.call("window", "isSimpleFullscreen")).value.simpleFullscreen === true && (await t.call("window", "setSimpleFullscreen", { enabled: false })).ok);
  t.check("isOccluded is boolean", typeof (await t.call("window", "isOccluded")).value === "boolean");
  t.check("isHovered shape", typeof (await t.call("window", "isHovered")).value.hovered === "boolean");
  t.check("getCursorPoint", Number.isFinite((await t.call("window", "getCursorPoint")).value.x));
  t.check("setFocusable off: focus refused", (await t.call("window", "setFocusable", { enabled: false })).ok && (await t.call("window", "focus")).error?.code === "unavailable");
  t.check("setFocusable on: focus", (await t.call("window", "setFocusable", { enabled: true })).ok && (await t.call("window", "focus")).ok);
  t.check("hide/show", (await t.call("window", "hide")).ok && (await t.call("window", "show")).ok);
  t.check("unknown windowId → invalid_args", (await t.call("window", "getTitle", { windowId: 999 })).error?.code === "invalid_args");

  // multi-window + events + veto
  const created = t.waitEvent("created");
  const w2 = await t.call("window", "create", { label: "second", title: "Second", width: 400, height: 300, path: "/" });
  t.check("create", w2.ok && w2.value.windowId > 0 && w2.value.label === "second", w2);
  t.check("created event", (await created)?.label === "second");
  t.check("duplicate label → invalid_args", (await t.call("window", "create", { label: "second" })).error?.code === "invalid_args");
  t.check("list has 2", (await t.call("window", "list")).value.length === 2);
  t.check("ops by windowId", (await t.call("window", "setTitle", { title: "Renamed", windowId: w2.value.windowId })).ok && (await t.call("window", "getTitle", { windowId: w2.value.windowId })).value === "Renamed");
  t.check("arm veto", (await t.call("window", "setCloseVeto", { enabled: true, windowId: w2.value.windowId })).value?.armed === true);
  const will = t.waitEvent("willClose");
  t.native.shell_window_close(w2.value.windowId); // OS-style close (performClose)
  t.check("veto → willClose, window stays", (await will)?.windowId === w2.value.windowId && (await t.call("window", "list")).value.length === 2);
  const closed = t.waitEvent("closed");
  t.check("close op bypasses veto", (await t.call("window", "close", { windowId: w2.value.windowId })).ok);
  t.check("closed event", (await closed)?.windowId === w2.value.windowId);
  await t.sleep(100);
  t.check("list back to 1", (await t.call("window", "list")).value.length === 1);
  t.check("page bridge: window.getTitle resolves caller window", (await t.pageCall("window", "getTitle") as any).value === "Hi ✓");
  // The last window, closed by code: the quit guards are asked with its page still there. One keeps it, and its veto.
  await t.call("app", "subscribeQuit", { token: "last-window", phase: "quitRequested" });
  await t.call("window", "setCloseVeto", { enabled: true });
  const asked = t.waitEvent("quitRequested");
  await t.call("window", "close");
  const request = await asked;
  const cancelled = t.waitEvent("quitCancelled");
  await t.call("app", "replyQuit", { token: "last-window", phase: "quitRequested", requestId: request?.requestId, decision: "cancel" });
  t.check("close op on the last window: the quit guards are asked, and can keep it", request?.reason === "lastWindowClosed" && !!(await cancelled) && (await t.page("return 40 + 2")) === 42, request);
  await t.sleep(300);
  const again = t.waitEvent("willClose");
  t.native.shell_window_close(t.windowId);
  t.check("… its veto is still armed", (await again)?.windowId === 0);
  await t.call("window", "setCloseVeto", { enabled: false });
  await t.call("app", "unsubscribeQuit", { token: "last-window" });
  t.skip("setFullscreen / showCharacterPalette / setCursorPosition / setCursorHidden / requestAttention", "Space transition or moves the user's cursor");
};
