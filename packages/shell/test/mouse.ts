// The real mouse, for what synthetic events can't tell: the system's own drags. It moves the pointer of the
// computer the tests run on, so only in CI, or when asked (DESKTOP_TEST_MOUSE=1). In points of the screen.
// macOS: needs the Accessibility permission. Linux: X11, with xdotool.
import { dlopen, FFIType as T, type Pointer } from "bun:ffi";

interface Mouse {
	move(x: number, y: number): void;
	down(): void;
	up(): void;
	escape(): void;
}

const mac = (): Mouse => {
	const cg = dlopen("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics", {
		CGEventCreateMouseEvent: { args: [T.ptr, T.u32, T.f64, T.f64, T.u32], returns: T.ptr }, // a CGPoint goes as two doubles
		CGEventCreateKeyboardEvent: { args: [T.ptr, T.u16, T.bool], returns: T.ptr },
		CGEventPost: { args: [T.u32, T.ptr], returns: T.void },
	}).symbols;
	let [x, y, pressed] = [0, 0, false];
	const post = (type: number) => cg.CGEventPost(0, cg.CGEventCreateMouseEvent(null, type, x, y, 0) as Pointer);
	return {
		move: (toX, toY) => (([x, y] = [toX, toY]), post(pressed ? 6 : 5)),
		down: () => ((pressed = true), post(1)),
		up: () => ((pressed = false), post(2)),
		escape: () => [true, false].forEach((down) => cg.CGEventPost(0, cg.CGEventCreateKeyboardEvent(null, 53, down) as Pointer)),
	};
};

const win32 = (): Mouse => {
	const user = dlopen("user32.dll", {
		GetSystemMetrics: { args: [T.i32], returns: T.i32 },
		keybd_event: { args: [T.u8, T.u8, T.u32, T.u64], returns: T.void },
		mouse_event: { args: [T.u32, T.u32, T.u32, T.u32, T.u64], returns: T.void },
	}).symbols;
	const [width, height] = [user.GetSystemMetrics(0), user.GetSystemMetrics(1)];
	const part = (at: number, of: number) => Math.round((at * 65535) / (of - 1));
	return {
		move: (x, y) => user.mouse_event(0x8001, part(x, width), part(y, height), 0, 0), // move, absolute
		down: () => user.mouse_event(2, 0, 0, 0, 0),
		up: () => user.mouse_event(4, 0, 0, 0, 0),
		escape: () => [0, 2].forEach((up) => user.keybd_event(0x1b, 0, up, 0)),
	};
};

const x11 = (): Mouse => {
	const run = (...args: string[]) => void Bun.spawnSync(["xdotool", ...args]);
	return {
		move: (x, y) => run("mousemove", String(Math.round(x)), String(Math.round(y))),
		down: () => run("mousedown", "1"),
		up: () => run("mouseup", "1"),
		escape: () => run("key", "Escape"),
	};
};

type Point = { x: number; y: number };
const mouse = process.platform === "darwin" ? mac : process.platform === "win32" ? win32 : x11;
let system: Mouse | undefined;
let at: Point = { x: 0, y: 0 };

export const move = (to: Point) => (system ??= mouse()).move((at = to).x, to.y);
export const release = () => (system ??= mouse()).up();
export const escape = () => (system ??= mouse()).escape();

/** Presses there. */
export async function press(from: Point): Promise<void> {
	move({ x: from.x - 3, y: from.y });
	await Bun.sleep(60);
	move(from);
	await Bun.sleep(60);
	system!.down();
	await Bun.sleep(120);
}

/** As a hand does, in small moves: a system starts a drag after a few. */
export async function glide(to: Point, steps = 24): Promise<void> {
	const from = at;
	for (let i = 1; i <= steps; i++) {
		move({ x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps });
		await Bun.sleep(16);
	}
}
