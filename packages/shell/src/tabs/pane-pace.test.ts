// Which pages take their pane's size at a frame of a drag. (In a page: examples/panes/tests/retain.test.ts.)
import { expect, test } from "bun:test";
import { BUDGET, PanePace, QUICK } from "./pane-pace.ts";

/** Frames of a drag where each page waits at each one: which were drawn at each. `after`: what they take in the next one. */
function drag(pace: PanePace, costs: Record<string, number>, frames: number, { rests = false, after = {} as Record<string, number> } = {}) {
  let left = 0;
  const drawn = Array.from({ length: frames }, () => {
    const now = pace.next(Object.keys(costs), rests);
    pace.frame(left + now.reduce((sum, id) => sum + costs[id]!, 0));
    left = now.reduce((sum, id) => sum + (after[id] ?? 0), 0);
    return now.join("+");
  });
  pace.start(new Map());
  return drawn;
}

test("quick pages: each alone once, to know, then all of them at every frame", () => {
  expect(drag(new PanePace(), { a: 2, b: 3 }, 7)).toEqual(["a", "", "b", "", "a+b", "a+b", "a+b"]);
});

test("a slow page: tried twice, then it waits for the pointer to rest", () => {
  const pace = new PanePace();
  expect(drag(pace, { a: 2, slow: 30 }, 12)).toEqual(["a", "", "slow", "", "a", "", "slow", "", "a", "a", "a", "a"]);
  // The next drag knows.
  expect(drag(pace, { a: 2, slow: 30 }, 2)).toEqual(["a", "a"]);
  expect(drag(pace, { slow: 30 }, 2)).toEqual(["", ""]);
  expect(drag(pace, { a: 2, slow: 30 }, 4, { rests: true })).toEqual(["slow", "", "a", ""]);
});

test("what it does in the next frame counts: a chart is drawn again in that one", () => {
  const after = { chart: 50 };
  expect(drag(new PanePace(), { chart: 4 }, 6, { after })).toEqual(["chart", "", "chart", "", "", ""]);
  // It has one from now on.
  const pace = new PanePace();
  drag(pace, { chart: 4 }, 4);
  expect(drag(pace, { chart: 4 }, 12, { after }).slice(-3)).toEqual(["", "", ""]);
});

test("two that don't fit in a frame take turns", () => {
  const cost = BUDGET * 0.8;
  expect(drag(new PanePace(), { a: cost, b: cost }, 8)).toEqual(["a", "", "b", "", "a", "b", "a", "b"]);
});

test("slow once: that can be anything else", () => {
  const pace = new PanePace();
  drag(pace, { a: 2 }, 2);
  drag(pace, { a: 50 }, 1);
  expect(drag(pace, { a: 2 }, 3)).toEqual(["a", "a", "a"]);
});

test("one of them gets slow: found, and the others go on", () => {
  const pace = new PanePace();
  drag(pace, { a: 2, b: 2 }, 5);
  const after = drag(pace, { a: 2, b: 30 }, 16);
  expect(after.slice(0, 4)).toEqual(["a+b", "a+b", "", "a"]);
  expect(after.slice(-4)).toEqual(["a", "a", "a", "a"]);
});

test("one of two that take turns gets slow, at once or in the next frame: found too", () => {
  for (const [a, after] of [[35, 0], [8, 50]] as const) {
    const pace = new PanePace();
    drag(pace, { a: 8, b: 8 }, 6);
    const drawn = drag(pace, { a, b: 8 }, 24, { after: { a: after } });
    expect(drawn.slice(-6)).toEqual(["b", "b", "b", "b", "b", "b"]);
  }
});

test("what a page is drawn after doesn't count as its own", () => {
  const pace = new PanePace();
  drag(pace, { chart: 1 }, 3, { after: { chart: 9 } });
  expect(drag(pace, { chart: 1, plain: 4 }, 10, { after: { chart: 9 } }).filter(Boolean)).toContain("plain");
  expect(drag(pace, { plain: 4 }, 3)).toEqual(["plain", "plain", "plain"]);
});

test("a slow page is quick again when it clearly is, seen when the pointer rests", () => {
  const pace = new PanePace();
  drag(pace, { a: 30 }, 4);
  drag(pace, { a: (QUICK + BUDGET) / 2 }, 2, { rests: true });
  expect(drag(pace, { a: 2 }, 2)).toEqual(["", ""]);
  drag(pace, { a: 2 }, 2, { rests: true });
  expect(drag(pace, { a: 2 }, 2)).toEqual(["a", "a"]);
});

test("a tab at another address is another page", () => {
  const pace = new PanePace();
  const at = (address: string) => pace.start(new Map([["a", address]]));
  const frames = (ms: number, count: number) => Array.from({ length: count }, () => [pace.next(["a"], false).join(), pace.frame(ms)][0]);
  at("/slow");
  expect(frames(30, 5)).toEqual(["a", "", "a", "", ""]);
  at("/slow");
  expect(frames(30, 1)).toEqual([""]);
  at("/quick");
  expect(frames(2, 4)).toEqual(["a", "", "a", "a"]);
});

test("what the app does at each frame doesn't count as the pages': a first frame without them, to know", () => {
  const pace = new PanePace();
  const frames = (own: number, count: number) =>
    Array.from({ length: count }, () => {
      const now = pace.next(["a"], false);
      pace.frame(18 + (now.length ? own : 0));
      return now.join();
    });
  pace.start(new Map([["a", "/"]]), true);
  expect(frames(4, 5)).toEqual(["", "a", "", "a", "a"]);
  pace.start(new Map([["a", "/other"]]), true);
  expect(frames(30, 6)).toEqual(["", "a", "", "a", "", ""]);
});

test("the pointer rests before that first frame: they take their size", () => {
  const pace = new PanePace();
  pace.start(new Map([["a", "/"]]), true);
  expect([pace.next(["a"], false), pace.next(["a"], true)]).toEqual([[], ["a"]]);
});
