<script lang="ts">
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import { island, islandPath, windowSize } from '#lib/geometry.ts';
	import { createSpring } from '#lib/spring.ts';
	import { createMicrophone } from '#lib/microphone.ts';

	const notch = {
		width: Number(page.url.searchParams.get('notchWidth') ?? 200),
		height: Number(page.url.searchParams.get('notchHeight') ?? 0)
	};
	const size = windowSize(notch);
	const cx = size.width / 2;

	// Open with a lively spring that overshoots a little; the level follows the voice, smoothed.
	const openness = createSpring(0, { stiffness: 380, damping: 24, mass: 1 });
	const loudness = createSpring(0, { stiffness: 220, damping: 26, mass: 1 });

	// Nothing here is Svelte state: each frame draws the canvases and changes no DOM. Two canvases:
	// the island, drawn again only when its shape moves, and the waves on top, drawn each frame.
	let shapeCanvas: HTMLCanvasElement;
	let wavesCanvas: HTMLCanvasElement;
	// Made in onMount: the page also renders on the server, where there's no Web Audio.
	let mic: ReturnType<typeof createMicrophone>;
	let listening = false;
	let starting = false;
	let error = '';
	let frame = 0;
	let last = 0;
	let drawnP = NaN;
	let wavesBlank = true;

	// Opening starts the microphone first, and the island opens once it's live: some 80 ms later, but
	// with the waves there from its first frame. Starting the microphone freezes the page for 70 to
	// 160 ms, and this way the freeze comes before the motion, not in it.
	async function toggle() {
		if (starting) return;
		listening = !listening;
		error = '';
		if (!listening) {
			openness.target = 0;
			loudness.target = 0;
			mic.stop();
			run();
			return;
		}
		starting = true;
		try {
			await mic.start();
		} catch (e) {
			error = 'No microphone access'; // the island opens anyway, to say so
			console.error('[notch] microphone:', e);
		}
		starting = false;
		openness.target = 1;
		run();
	}

	// The loop runs while something moves, and stops once the island is closed and still.
	function run() {
		if (frame) return;
		last = performance.now();
		frame = requestAnimationFrame(tick);
	}

	function tick(now: number) {
		const dt = (now - last) / 1000;
		last = now;
		if (mic.open) loudness.target = mic.level();
		const p = openness.step(dt);
		const level = loudness.step(dt);
		drawShape(p);
		drawWaves(now, p, level);
		const still = !listening && openness.settled && loudness.settled;
		frame = still ? 0 : requestAnimationFrame(tick);
	}

	function context(canvas: HTMLCanvasElement) {
		const ctx = canvas.getContext('2d');
		if (!ctx) return null;
		const dpr = devicePixelRatio || 1;
		if (canvas.width !== size.width * dpr) (canvas.width = size.width * dpr), (canvas.height = size.height * dpr);
		ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
		return ctx;
	}

	const outline = (p: number) => {
		const shape = island(notch, p);
		return { shape, path: new Path2D(islandPath(cx, shape.width, shape.height, shape.radius)) };
	};

	// The island, with a shadow that comes in as it opens: only when its shape changed.
	function drawShape(p: number) {
		if (p === drawnP) return;
		drawnP = p;
		const ctx = context(shapeCanvas);
		if (!ctx) return;
		ctx.clearRect(0, 0, size.width, size.height);
		const { path } = outline(p);
		ctx.save();
		ctx.shadowColor = `rgba(0, 0, 0, ${0.35 * Math.min(1, Math.max(0, p))})`;
		ctx.shadowBlur = 16;
		ctx.shadowOffsetY = 6;
		ctx.fillStyle = '#000';
		ctx.fill(path);
		ctx.restore();
	}

	const ribbons = [
		{ color: '#7c7cff', speed: 1.6, freq: 1.4, amp: 1 },
		{ color: '#48c9ff', speed: -1.1, freq: 2.1, amp: 0.7 },
		{ color: '#ff6fb1', speed: 0.8, freq: 2.9, amp: 0.45 }
	];

	// The content below the notch, once there's room for it: the dot, then the waves (or the error).
	// Closing, the waves calm down as the voice's level falls, and the island folds over them.
	function drawWaves(time: number, p: number, level: number) {
		const shown = Math.max(0, Math.min(1, (p - 0.55) / 0.45));
		if (shown <= 0 && wavesBlank) return;
		const ctx = context(wavesCanvas);
		if (!ctx) return;
		ctx.clearRect(0, 0, size.width, size.height);
		wavesBlank = shown <= 0;
		if (wavesBlank) return;
		const { shape, path } = outline(p);
		const left = cx - shape.width / 2 + 18;
		const width = shape.width - 36;
		const top = notch.height + 6;
		const height = shape.height - notch.height - 14;
		if (width <= 0 || height <= 0) return;
		ctx.save();
		ctx.clip(path);
		ctx.globalAlpha = shown;
		const mid = top + height / 2;
		ctx.fillStyle = listening && !error ? '#ff453a' : '#555';
		ctx.beginPath();
		ctx.arc(left + 4, mid, 4, 0, Math.PI * 2);
		ctx.fill();
		if (error) {
			ctx.fillStyle = '#ffb4ab';
			ctx.font = '13px -apple-system, system-ui, sans-serif';
			ctx.textBaseline = 'middle';
			ctx.fillText(error, left + 18, mid);
		} else {
			// Three ribbons of sine waves, their height following the voice, their phase drifting with time.
			const x0 = left + 18;
			const w = width - 18;
			const t = time / 1000;
			ctx.lineWidth = 2;
			ctx.globalAlpha = shown * 0.85;
			for (const r of ribbons) {
				ctx.beginPath();
				for (let x = 0; x <= w; x += 2) {
					const u = x / w;
					const envelope = Math.sin(Math.PI * u); // calm at the ends, full in the middle
					const y = mid + Math.sin(u * Math.PI * 2 * r.freq + t * r.speed * 3) * envelope * (2 + level * height * 0.42) * r.amp;
					x === 0 ? ctx.moveTo(x0 + x, y) : ctx.lineTo(x0 + x, y);
				}
				ctx.strokeStyle = r.color;
				ctx.stroke();
			}
		}
		ctx.restore();
	}

	onMount(() => {
		mic = createMicrophone();
		drawShape(0);
		const offToggle = host.onBroadcast('island', () => void toggle());
		const offPress = host.shortcuts.onPressed(({ id }) => id === 'listen' && void toggle());
		host.shortcuts.register({ accelerator: 'Ctrl+Alt+N', id: 'listen' }).catch((e) => console.error('[notch] shortcut:', e));
		return () => {
			cancelAnimationFrame(frame);
			offToggle();
			offPress();
			void host.shortcuts.unregister({ id: 'listen' });
			mic.stop();
		};
	});
</script>

<canvas bind:this={shapeCanvas} style:width="{size.width}px" style:height="{size.height}px" aria-hidden="true"></canvas>
<canvas bind:this={wavesCanvas} style:width="{size.width}px" style:height="{size.height}px" aria-hidden="true"></canvas>

<style>
	:global(html, body) {
		margin: 0;
		overflow: hidden;
		background: transparent;
	}
	canvas {
		position: absolute;
		inset: 0;
		display: block;
	}
</style>
