// Exercise the portable placement code without opening a native window.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cxx = Bun.which("c++") ?? Bun.which("clang++") ?? Bun.which("g++");

// One case a line on stdin: { anchor, size, displays, cursor?, tray?, target? }; out, the frame or the error.
const PROGRAM = `
#include <iostream>
#include "anchor.hpp"
using namespace sd::anchor;
static Rect R(const json &j) { return {j[0].get<double>(), j[1].get<double>(), j[2].get<double>(), j[3].get<double>()}; }
int main() {
  std::string line;
  while (std::getline(std::cin, line)) {
    json c = json::parse(line);
    Spec s;
    std::string e = parse(c["anchor"], s);
    if (!e.empty()) { std::cout << json{{"error", e}}.dump() << "\\n"; continue; }
    World w;
    for (auto &d : c["displays"]) {
      Display x;
      x.id = d["id"].get<long long>(), x.bounds = R(d["bounds"]), x.work = R(d["work"]), x.primary = d.value("primary", false);
      if (d.contains("notch")) x.notched = true, x.notch = R(d["notch"]);
      w.displays.push_back(x);
    }
    if (c.contains("cursor")) w.cursorX = c["cursor"][0].get<double>(), w.cursorY = c["cursor"][1].get<double>();
    if (c.contains("tray")) w.hasTray = true, w.tray = R(c["tray"]);
    if (c.contains("target")) w.hasTarget = true, w.target = R(c["target"]);
    Result r = place(s, c["size"][0].get<double>(), c["size"][1].get<double>(), w);
    if (!r.ok) std::cout << json{{"error", r.error}}.dump() << "\\n";
    else std::cout << json{{"frame", {r.frame.x, r.frame.y, r.frame.width, r.frame.height}}, {"followsCursor", s.followsCursor()}}.dump() << "\\n";
  }
}
`;

// A laptop with a notch, and a display on its right.
const laptop = { id: 1, bounds: [0, 0, 1512, 982], work: [0, 38, 1512, 944], primary: true, notch: [646, 0, 220, 38] };
const external = { id: 2, bounds: [1512, 0, 1920, 1080], work: [1512, 25, 1920, 1055] };
const displays = [laptop, external];

type Case = { anchor: unknown; size: [number, number]; displays?: unknown[]; cursor?: [number, number]; tray?: number[]; target?: number[] };
let run: (cases: Case[]) => { frame?: number[]; error?: string; followsCursor?: boolean }[];
let dir: string | undefined;

afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

beforeAll(() => {
  if (!cxx) return;
  dir = mkdtempSync(join(tmpdir(), "sd-anchor-"));
  const exe = join(dir, process.platform === "win32" ? "main.exe" : "main");
  writeFileSync(join(dir, "main.cc"), PROGRAM);
  const include = resolve(import.meta.dir, "../native/portable");
  const built = Bun.spawnSync([cxx, "-std=c++17", `-I${include}`, join(dir, "main.cc"), "-o", exe], { stderr: "pipe" });
  if (built.exitCode !== 0) throw new Error(built.stderr.toString());
  run = (cases) => {
    const input = cases.map((c) => JSON.stringify({ displays, cursor: [700, 500], ...c })).join("\n") + "\n";
    const out = Bun.spawnSync([exe], { stdin: Buffer.from(input) }).stdout.toString().trim();
    return out.split(/\r?\n/).map((l) => JSON.parse(l));
  };
}, 60_000);

const frame = (c: Case) => run([c])[0]!.frame;
const error = (c: Case) => run([c])[0]!.error;

test.skipIf(!cxx)("the notch: centered on it, from the display's top edge; without one, the top middle", () => {
  expect(frame({ anchor: "notch", size: [520, 130] })).toEqual([496, 0, 520, 130]);
  // The notch's display, not the one under the cursor.
  expect(frame({ anchor: "notch", size: [520, 130], cursor: [2000, 500] })).toEqual([496, 0, 520, 130]);
  expect(frame({ anchor: "notch", size: [400, 100], displays: [{ ...laptop, notch: undefined }, external] })).toEqual([556, 0, 400, 100]);
  expect(frame({ anchor: { to: "notch", display: 2 }, size: [400, 100] })).toEqual([2272, 0, 400, 100]);
  expect(frame({ anchor: { to: "notch", offset: { y: -4 } }, size: [520, 130] })).toEqual([496, -4, 520, 130]);
});

test.skipIf(!cxx)("a display: a position in its work area, on the display under the cursor unless told", () => {
  // Under the cursor (on the external display); the work area leaves its menu bar out.
  expect(frame({ anchor: "topRight", size: [300, 80], cursor: [2000, 500] })).toEqual([3132, 25, 300, 80]);
  expect(frame({ anchor: { to: "display", at: "topRight", margin: 12, display: "primary" }, size: [300, 80], cursor: [2000, 500] })).toEqual([
    1200, 50, 300, 80,
  ]);
  expect(frame({ anchor: { to: "display", display: 1 }, size: [500, 300], cursor: [2000, 500] })).toEqual([506, 360, 500, 300]);
  // A bar along the whole bottom of the display, over the Dock.
  expect(frame({ anchor: { to: "display", at: "bottom", fill: "width", margin: 10, area: "full" }, size: [200, 80] })).toEqual([10, 892, 1492, 80]);
  // A launcher a little lower than the top.
  expect(frame({ anchor: { to: "display", at: "top", display: "primary", offset: { y: 200 } }, size: [680, 60] })).toEqual([416, 238, 680, 60]);
  // A display that's gone: the primary.
  expect(frame({ anchor: { to: "display", display: 9 }, size: [500, 300] })).toEqual([506, 360, 500, 300]);
});

test.skipIf(!cxx)("the cursor: below it and to its right, the other way where the screen ends", () => {
  expect(frame({ anchor: "cursor", size: [200, 150], cursor: [100, 100] })).toEqual([100, 100, 200, 150]);
  expect(frame({ anchor: "cursor", size: [200, 150], cursor: [1500, 970] })).toEqual([1300, 820, 200, 150]);
  expect(frame({ anchor: { to: "cursor", side: "right", align: "center", gap: 6 }, size: [100, 40], cursor: [300, 300] })).toEqual([306, 280, 100, 40]);
  expect(run([{ anchor: "cursor", size: [1, 1] }, { anchor: { to: "display", display: "primary" }, size: [1, 1] }]).map((r) => r.followsCursor)).toEqual([
    true,
    false,
  ]);
});

test.skipIf(!cxx)("the tray item: under it, kept on the screen", () => {
  expect(frame({ anchor: "tray", size: [200, 300], tray: [1300, 0, 30, 38] })).toEqual([1215, 38, 200, 300]);
  expect(frame({ anchor: { to: "tray", gap: 4, align: "end" }, size: [200, 300], tray: [1300, 0, 30, 38] })).toEqual([1130, 42, 200, 300]);
  expect(frame({ anchor: "tray", size: [200, 300], tray: [1490, 0, 20, 38] })).toEqual([1312, 38, 200, 300]);
  expect(error({ anchor: "tray", size: [200, 300] })).toBe("no tray item is placed");
});

test.skipIf(!cxx)("a window: beside it, inside it, or on a rect of its page", () => {
  const target = [200, 200, 800, 600];
  expect(frame({ anchor: { to: "window" }, size: [300, 400], target })).toEqual([1000, 200, 300, 400]);
  expect(frame({ anchor: { to: "window", side: "right", gap: 8, fill: "height" }, size: [300, 100], target })).toEqual([1008, 200, 300, 600]);
  // No room on the left: on the right.
  expect(frame({ anchor: { to: "window", side: "left", gap: 8 }, size: [300, 100], target })).toEqual([1008, 200, 300, 100]);
  expect(frame({ anchor: { to: "window", side: "top", align: "center", gap: 10 }, size: [400, 50], target })).toEqual([400, 140, 400, 50]);
  expect(frame({ anchor: { to: "window", at: "bottomRight", margin: 12 }, size: [100, 40], target })).toEqual([888, 748, 100, 40]);
  expect(error({ anchor: { to: "window" }, size: [300, 400] })).toBe("no such window");
});

test.skipIf(!cxx)("what isn't an anchor is said", () => {
  expect(error({ anchor: "nowhere", size: [1, 1] })).toContain("unknown anchor `nowhere`");
  expect(error({ anchor: 3, size: [1, 1] })).toContain("a name or an object");
  expect(error({ anchor: { to: "moon" }, size: [1, 1] })).toContain("`to` is notch, display");
  expect(error({ anchor: { to: "cursor", at: "top" }, size: [1, 1] })).toBe("`at` doesn't apply to an anchor to the cursor");
  expect(error({ anchor: { to: "window", at: "top", side: "left" }, size: [1, 1] })).toContain("one or the other");
  expect(error({ anchor: { to: "display", fill: "depth" }, size: [1, 1] })).toBe("`fill` is 'width' or 'height'");
  expect(error({ anchor: { to: "window", side: "top", fill: "height" }, size: [1, 1] })).toContain("goes with the left or right side");
  expect(error({ anchor: { to: "display", display: "main" }, size: [1, 1] })).toContain("`display` is 'cursor', 'primary'");
  expect(error({ anchor: { to: "window", rect: { x: 1 } }, size: [1, 1] })).toContain("`rect` is");
  expect(error({ anchor: { to: "display", margin: "4" }, size: [1, 1] })).toBe("`margin` is a number");
});
