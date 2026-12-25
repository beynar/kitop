// host.windowState as server code has it, on a window with a title bar.
import { beforeEach, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initPlatformForTests } from "./bus.ts";
import { windowState } from "./windowState.ts";

const TITLE_BAR = 28;
let bounds = { x: 0, y: 0, width: 0, height: 0 };
let screens = [{ x: 0, y: 25, width: 1440, height: 875 }];
let denied: string[] = [];
let code = "denied";
let calls: string[] = [];
const dir = mkdtempSync(join(tmpdir(), "kitop-window-state-"));
const ops: Record<string, (a: any) => unknown> = {
  "app.getPath": () => dir,
  "screen.getAllDisplays": () => screens.map((workArea) => ({ workArea })),
  "window.getBounds": () => ({ bounds: { ...bounds }, state: "normal" }),
  "window.getSize": () => ({ width: bounds.width, height: bounds.height - TITLE_BAR }),
  "window.isMinimized": () => ({ minimized: false }),
  "window.setPosition": ({ x, y }) => void Object.assign(bounds, { x, y }),
  "window.setSize": ({ width, height }) => void Object.assign(bounds, { width, height: height + TITLE_BAR }),
};
beforeEach(() => {
  denied = [];
  calls = [];
  initPlatformForTests({
    platformCall(request) {
      const { service, op, args } = JSON.parse(request);
      calls.push(`${service}.${op}`);
      if (denied.includes(`${service}.${op}`)) return JSON.stringify({ ok: false, error: { code, message: op } });
      return JSON.stringify({ ok: true, value: ops[`${service}.${op}`]?.(args) ?? null });
    },
  });
});
const place = { x: 300, y: 200, width: 640, height: 480 };

test("back where it was and as large, title bar included", async () => {
  bounds = { ...place };
  await windowState.save({ flags: ["position", "size"] });
  bounds = { x: 0, y: 25, width: 900, height: 700 };
  await windowState.restore();
  expect(bounds).toEqual(place);
});

test("the position alone: its size is its own, on a smaller screen too", async () => {
  screens = [{ x: 0, y: 25, width: 1440, height: 875 }, { x: 1440, y: 0, width: 1920, height: 1080 }];
  bounds = { x: 2200, y: 100, width: 640, height: 480 };
  await windowState.save({ flags: ["position"] });
  screens = [{ x: 0, y: 25, width: 1024, height: 700 }];
  bounds = { x: 10, y: 30, width: 1400, height: 900 };
  calls = [];
  await windowState.restore();
  expect(bounds).toEqual({ x: 0, y: 25, width: 1400, height: 900 });
  expect(calls).not.toContain("window.setSize");
  screens = [{ x: 0, y: 25, width: 1440, height: 875 }];
});

test("what an app's bridge.allow had no reason to name isn't needed", async () => {
  denied = ["window.getSize"];
  bounds = { ...place };
  await windowState.save({ flags: ["position"] });
  expect(calls).not.toContain("window.getSize");
  const saved = await windowState.save({ flags: ["position", "size"] });
  expect(saved.contentSize).toBeUndefined();
  await windowState.restore();
  expect(bounds).toEqual(place);
  denied = [];
  await windowState.restore({ flags: ["size"] });
  expect(bounds).toEqual(place);
});

test("two saves at once: the last one asked is what stays, though the first has more to ask", async () => {
  bounds = { ...place };
  const both = Promise.all([windowState.save(), windowState.save({ flags: ["position"] })]);
  expect((await both)[1].flags).toEqual(["position"]);
  expect((await windowState.load())!.flags).toEqual(["position"]);
  // Each is the window as it was when asked.
  const [, second] = [windowState.save(), windowState.save({ flags: ["position"] })];
  bounds = { ...place, x: 0 };
  expect((await second).bounds.x).toBe(place.x);
});

test("a query that fails for another reason isn't saved as if it had an answer", async () => {
  bounds = { ...place };
  denied = ["window.getSize"];
  code = "internal";
  await expect(windowState.save({ flags: ["size"] })).rejects.toThrow();
  code = "denied";
});
