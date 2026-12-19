// The microphone's loudness, 0–1, read each frame from Web Audio in the page: no native code.
//
// The audio graph is made once, when the page loads, and kept suspended: making an AudioContext
// costs the page's main thread a long moment, which would freeze an animation running then.
// Opening only asks for the microphone and plugs it in.

export function createMicrophone() {
	const context = new AudioContext();
	void context.suspend();
	const analyser = context.createAnalyser();
	analyser.fftSize = 1024;
	analyser.smoothingTimeConstant = 0.6;
	const samples = new Float32Array(analyser.fftSize);
	let stream: MediaStream | null = null;
	let source: MediaStreamAudioSourceNode | null = null;

	return {
		get open() {
			return stream !== null;
		},
		/** Ask for the microphone and plug it in. */
		async start() {
			const s = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
			stream = s;
			source = context.createMediaStreamSource(s);
			source.connect(analyser);
			await context.resume();
		},
		/** Loudness now: the signal's RMS, on a curve that makes speech fill the range. */
		level() {
			if (!stream) return 0;
			analyser.getFloatTimeDomainData(samples);
			let sum = 0;
			for (const s of samples) sum += s * s;
			const rms = Math.sqrt(sum / samples.length);
			return Math.min(1, Math.pow(rms * 9, 0.7));
		},
		/** Unplug and release the microphone; the graph stays, suspended, for the next time. */
		stop() {
			source?.disconnect();
			source = null;
			for (const track of stream?.getTracks() ?? []) track.stop();
			stream = null;
			void context.suspend();
		}
	};
}
