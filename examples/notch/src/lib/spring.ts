// A damped spring stepped each frame: it carries its velocity, so a target that changes mid-way
// (open, then close at once) turns smoothly instead of starting over.

export type SpringOptions = { stiffness: number; damping: number; mass: number };

export function createSpring(value: number, options: SpringOptions) {
	let velocity = 0;
	let target = value;
	return {
		get value() {
			return value;
		},
		get target() {
			return target;
		},
		set target(next: number) {
			target = next;
		},
		/** At rest: close enough to its target, and barely moving. */
		get settled() {
			return Math.abs(target - value) < 0.0005 && Math.abs(velocity) < 0.0005;
		},
		/** Advance by `dt` seconds, in small steps so a long frame stays stable. */
		step(dt: number) {
			const { stiffness, damping, mass } = options;
			for (let left = Math.min(dt, 0.064); left > 0; left -= 1 / 240) {
				const h = Math.min(left, 1 / 240);
				const force = -stiffness * (value - target) - damping * velocity;
				velocity += (force / mass) * h;
				value += velocity * h;
			}
			if (this.settled) (value = target), (velocity = 0);
			return value;
		}
	};
}
