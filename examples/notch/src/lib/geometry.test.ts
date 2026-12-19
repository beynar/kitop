import { expect, test } from 'bun:test';
import { DROP, GROW_WIDTH, MARGIN, island, islandPath, windowSize } from './geometry.ts';
import { createSpring } from './spring.ts';

const notch = { width: 220, height: 38 };

test('closed, the island is exactly the notch; open, it is wider and lower', () => {
	expect(island(notch, 0)).toMatchObject({ width: 220, height: 38 });
	expect(island(notch, 1)).toMatchObject({ width: 220 + GROW_WIDTH, height: 38 + DROP });
});

test('the window holds the open island, with room to overshoot', () => {
	const size = windowSize(notch);
	const open = island(notch, 1.08);
	expect(size.width).toBeGreaterThanOrEqual(open.width + 16 + 2 * 10);
	expect(size.height).toBeGreaterThanOrEqual(open.height);
	expect(size.height - island(notch, 1).height).toBe(MARGIN);
});

test('the path hangs from the top edge, and is empty without a height', () => {
	const d = islandPath(200, 220, 38, 10);
	expect(d.startsWith('M 82 0')).toBe(true);
	expect(d.endsWith('Q 310 0 318 0 Z')).toBe(true);
	expect(islandPath(200, 220, 0, 10)).toBe('');
});

test('the spring reaches its target, overshooting on the way when lightly damped', () => {
	const s = createSpring(0, { stiffness: 380, damping: 22, mass: 1 });
	s.target = 1;
	let peak = 0;
	for (let i = 0; i < 240 && !s.settled; i++) peak = Math.max(peak, s.step(1 / 60));
	expect(s.settled).toBe(true);
	expect(s.value).toBe(1);
	expect(peak).toBeGreaterThan(1);
	expect(peak).toBeLessThan(1.15);
});
