import { afterEach, expect, test } from "bun:test";
import { backgroundOf, softSide } from "./pane-edge.ts";

const size = (width: number, height = 100) => ({ width, height });
const at = (left: number, right: number) => ({ left, right });

test("the side that moves, and how far the page stops from it", () => {
  // The page on the left of the line, cut then too short; the one on its right.
  expect(softSide(at(0, 500), at(0, 400), size(500), size(400))).toEqual({ side: "right", gap: 0 });
  expect(softSide(at(0, 500), at(0, 620), size(500), size(620))).toEqual({ side: "right", gap: 120 });
  expect(softSide(at(500, 900), at(400, 900), size(400), size(500))).toEqual({ side: "left", gap: 100 });
  // Both move, a pane between two others: as for a page that starts on the left.
  expect(softSide(at(300, 500), at(200, 450), size(200), size(250))).toEqual({ side: "right", gap: 50 });
  expect(softSide(at(0, 500), at(0, 500), size(500, 300), size(500, 200))).toEqual({ side: "bottom", gap: 0 });
  expect(softSide(at(0, 500), at(0, 500), size(500, 300), size(500, 380))).toEqual({ side: "bottom", gap: 80 });
});

afterEach(() => void delete (globalThis as any).getComputedStyle);
test("what's behind a page: what fills it, or what's around it", () => {
  (globalThis as any).getComputedStyle = (el: any) => ({ backgroundColor: el.color ?? "rgba(0, 0, 0, 0)" });
  const el = (color?: string, box = size(400), ...children: any[]) => {
    const made: any = { color, children, parentElement: null, getBoundingClientRect: () => box };
    for (const child of children) child.parentElement = made;
    return made;
  };
  const page = el(undefined, size(400), el("red", size(100)), el(undefined, size(400, 900), el("rgb(1, 2, 3)")));
  el("blue", size(900), page);
  expect(backgroundOf(page)).toBe("rgb(1, 2, 3)");
  const plain = el(undefined, size(400), el("rgba(1, 2, 3, 0.5)"));
  el("blue", size(900), el("color(srgb 1 0 0 / 0.5)", size(400), plain));
  expect(backgroundOf(plain)).toBe("blue");
  expect(backgroundOf(el())).toBe("transparent");
  expect(backgroundOf(el("color(display-p3 1 0 0)"))).toBe("color(display-p3 1 0 0)");
});
