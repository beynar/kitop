// What holds a quit, through the real src/platform (app-lifecycle.ts, unsaved.ts): the question a browser asks
// before it leaves a page with something unsaved, a dialog that waits for the user however long they take, and an
// update nobody is watching, which never waits. It runs for about 40 s: a phase has ten to answer.
import { dlopen, FFIType, ptr } from "bun:ffi";
import { cstr } from "../../src/ffi.ts";
import { appLifecycle } from "../../src/platform/app-lifecycle.ts";
import { callPlatform, deliverPlatformEvent, initPlatformForTests } from "../../src/platform/bus.ts";
import { askBeforeQuit, hasUnsavedChanges } from "../../src/platform/unsaved.ts";
import type { Harness } from "../harness-worker.ts";

export default async (t: Harness) => {
  initPlatformForTests({
    platformCall(request) {
      const { id, service, op, args } = JSON.parse(request);
      void t.call(service, op, args, 60_000).then((r) => deliverPlatformEvent("platformResult", { ...r, id }));
      return JSON.stringify({ pending: true });
    },
  });
  t.onEvent((name, data) => deliverPlatformEvent(name, data));
  (globalThis as any)[Symbol.for("kitop.api")] = { origin: await t.page("return location.origin") };
  const app = (op: string, args: Record<string, unknown> = {}) => t.call("app", op, args);
  const alive = async () => (await t.call("window", "isVisible")).value === true && (await t.page("return 40 + 2")) === 42;
  const linux = process.platform === "linux";
  const u64 = FFIType.u64, wide = (text: string) => ptr(Buffer.from(`${text}\0`, "utf16le"));
  const user32 = process.platform === "win32" ? dlopen("user32.dll", { FindWindowW: { args: [FFIType.ptr, FFIType.ptr], returns: u64 }, PostMessageW: { args: [u64, FFIType.u32, u64, u64], returns: FFIType.i32 } }).symbols : null;
  /** The system's question on screen: its button there, or null. */
  const question = async () => {
    if (user32) return Number(user32.FindWindowW(wide("#32770"), wide("Harness"))) || null;
    const { value } = await t.call("dialog", "_test", { action: "state" });
    return linux ? (value.message ? value.message.labels.join(" ") : null) : (value?.button ?? null);
  };
  const press = async (response: number) => (user32 ? user32.PostMessageW((await question()) ?? 0, 0x466 /* TDM_CLICK_BUTTON */, 100 + response, 0) : t.call("dialog", "_test", { action: "respond", response }));
  const until = async (what: () => unknown, ms = 4000) => {
    for (const end = Date.now() + ms; Date.now() < end; await t.sleep(50)) if (await what()) return true;
    return false;
  };
  const count = (event: string) => (t.events.get(event) ?? []).length;

  // ---- something unsaved ---------------------------------------------------------------
  t.check("nothing unsaved in a page that says nothing", (await hasUnsavedChanges()) === false);
  await t.page("window.__guard = (e) => e.preventDefault(); addEventListener('beforeunload', window.__guard); return 1");
  t.check("a beforeunload that prevents: unsaved", (await hasUnsavedChanges()) === true);
  await t.page("removeEventListener('beforeunload', window.__guard); window.onbeforeunload = () => 'draft'; return 1");
  t.check("… one that returns a text too", (await hasUnsavedChanges()) === true);
  await t.page("window.onbeforeunload = (e) => { if (!confirm('Leave?')) e.preventDefault(); }; return 1");
  t.check("… one that asks by itself shows nothing", (await hasUnsavedChanges()) === true && (await question()) === null);
  t.check("… and confirm() is the page's again", (await t.page("return confirm.toString().includes('native')")) === true);

  const off = askBeforeQuit("Harness");
  await t.sleep(100);
  let cancelled = t.waitEvent("quitCancelled", 6000);
  await app("quit");
  t.check("quitting asks the user first", await until(question), await question());
  await press(1);
  t.check("… Cancel keeps the app", !!(await cancelled) && (await alive()));
  cancelled = t.waitEvent("quitCancelled", 6000);
  t.native.shell_window_close(t.windowId);
  t.check("so does closing the last window", await until(question));
  await press(1);
  t.check("… and it stays open", !!(await cancelled) && (await alive()));
  await t.page("window.onbeforeunload = null; return 1");
  off();
  await t.sleep(100);

  // ---- the user takes their time ---------------------------------------------------------
  let answer: (d: "quit" | "cancel") => void = () => {};
  let held = appLifecycle.onQuitRequested(async () => {
    const { response } = await callPlatform<{ response: number }>("dialog", "showMessageBox", { message: "Save the draft?", buttons: ["Quit", "Cancel"], cancelId: 1 });
    return response === 0 ? "quit" : "cancel";
  });
  await t.sleep(100);
  await app("quit");
  t.check("a guard with a dialog of the system's", await until(question));
  const busy = await app("quit", { reason: "update" });
  t.check("an update doesn't quit over it", busy.error?.code === "busy", busy);
  await t.sleep(11_500);
  t.check("… past the deadline, the app still waits for the answer", count("quitTimedOut") === 0 && count("beforeQuit") === 0 && count("quitCancelled") === 2 && (await question()) !== null);
  cancelled = t.waitEvent("quitCancelled", 4000);
  await press(1);
  t.check("… which still counts", !!(await cancelled) && (await alive()));
  held();

  held = appLifecycle.onQuitRequested((request) => {
    request.hold();
    return new Promise((resolve) => (answer = resolve));
  });
  await t.sleep(100);
  await app("quit");
  await t.sleep(11_500);
  t.check("a guard that holds, for a question in a page, has no deadline either", count("quitTimedOut") === 0 && count("beforeQuit") === 0 && count("quitCancelled") === 3);
  cancelled = t.waitEvent("quitCancelled", 4000);
  answer("cancel");
  t.check("… and its answer counts", !!(await cancelled) && (await alive()));

  // ---- nobody is there -------------------------------------------------------------------
  cancelled = t.waitEvent("quitCancelled", 13_000);
  await app("quit", { reason: "update" });
  const refused = await cancelled;
  t.check("an update whose guard doesn't answer: the app stays", refused?.reason === "update" && count("quitTimedOut") === 1 && count("beforeQuit") === 0 && (await alive()), refused);
  held();
};
