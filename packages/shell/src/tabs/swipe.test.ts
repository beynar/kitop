// When a two-finger swipe goes somewhere: how far, how fast, and which way it was going when let go.
import { expect, test } from "bun:test";
import { goes, progressOf } from "./swipe.svelte.ts";

/** Fingers at a steady speed (points per ms), one event every 8 ms, up to `to`. */
const steady = (speed: number, to: number) => {
  const moves: { delta: number; time: number }[] = [];
  for (let time = 0, delta = 15; delta < to; time += 8, delta += speed * 8) moves.push({ delta, time });
  return [...moves, { delta: to, time: (moves.at(-1)?.time ?? 0) + 8 }];
};
const let_go = (moves: { delta: number; time: number }[], after = 8) => goes(moves, moves.at(-1)!.time + after);

test("the bubble is full at 150 points, either way", () => {
  expect([0, 15, 82.5, 150, 400, -82.5, -150].map(progressOf)).toEqual([0, 0, 0.5, 1, 1, 0.5, 1]);
});

test("far enough goes, however slow, and even after a stop", () => {
  expect(let_go(steady(0.1, 150))).toBe(true);
  expect(let_go(steady(0.1, 150), 2000)).toBe(true);
  expect(let_go(steady(0.1, 130))).toBe(false);
});

test("a quick one goes before the end, unless it's tiny or stopped first", () => {
  expect(let_go(steady(1, 60))).toBe(true);
  expect(let_go(steady(1, 60), 300)).toBe(false);
  expect(let_go(steady(1, 35))).toBe(false);
  expect(let_go(steady(0.3, 60))).toBe(false);
});

test("coming back cancels it, from any distance", () => {
  const back = [...steady(1, 145), { delta: 130, time: 160 }, { delta: 100, time: 168 }, { delta: 70, time: 176 }];
  expect(let_go(back)).toBe(false);
  expect(let_go([...steady(1, 100), { delta: -30, time: 120 }])).toBe(false);
  expect(goes([], 0)).toBe(false);
});
