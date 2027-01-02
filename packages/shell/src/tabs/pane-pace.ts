// Which pages take the size of their pane at a frame, while the line between two panes is dragged, or the room
// they all have changes (the window, a sidebar). What's dragged has to stay under the pointer, and a page can take
// longer to lay out than a frame has: one that's quick follows its pane at every frame, a slower one keeps its
// size, clipped by its pane, until the pointer rests. What a page takes is measured as it's drawn, since nothing
// says it before.

/** What a frame has (ms): past it, the line is late. */
export const FRAME = 16;
/** What the pages can take of it. */
export const BUDGET = 12;
/** A slow page is quick again under this: without a gap, one in between would change at each drag. */
export const QUICK = 6;
/** The pointer hasn't moved for this long (ms): it rests, the slow pages can take their size. */
export const REST = 100;

export class PanePace {
	/** What each page took last, drawn alone, and how many times in a row that was too long. */
	#took = new Map<string, { ms: number; slow: number }>();
	/** When each was last drawn. */
	#turns = new Map<string, number>();
	#turn = 0;
	/** Drawn alone, and counted until the end of the next frame: a chart is drawn again in that one. */
	#alone: { id: string; ms: number; frames: number } | null = null;
	/** Drawn in this frame, all known to be quick, and in the one before. */
	#drawn: string[] = [];
	#before: string[] = [];
	/** How many frames of this drag were too long with each of them, or right after. */
	#late = new Map<string, number>();
	#addresses = new Map<string, string>();
	/** What a frame takes without any of them: what the app does as its sidebar is dragged, for one. */
	#rest = 0;
	/** A first frame without them, to know: it's being counted, or still to come. */
	#asking: 'next' | 'now' | null = null;

	/** Of the pages waiting for a new size, those that take it in this frame. */
	next(waiting: string[], rests: boolean): string[] {
		if (this.#alone) return [];
		if (this.#asking && !rests) {
			this.#asking = 'now';
			return [];
		}
		const at = (id: string) => this.#turns.get(id) ?? 0;
		const now: string[] = [];
		let left = BUDGET;
		// The one that has waited longest first: two that don't fit in a frame take turns.
		for (const id of [...waiting].sort((a, b) => at(a) - at(b))) {
			const last = this.#took.get(id);
			// Not known, or slow only once, which can be anything else: alone, to know.
			if (rests || !last || last.slow === 1) {
				if (now.length) continue;
				if (this.#before.length) return []; // what they do in this frame isn't its own
				now.push(id);
				this.#alone = { id, ms: 0, frames: 2 };
				break;
			}
			if (last.slow || last.ms > left) continue;
			left -= last.ms;
			now.push(id);
		}
		this.#turn++;
		for (const id of now) this.#turns.set(id, this.#turn);
		if (!this.#alone) this.#drawn.push(...now);
		return now;
	}

	/** A frame is done, and took this long. */
	frame(total: number) {
		if (this.#asking === 'now') {
			this.#rest = total;
			this.#asking = null;
			return;
		}
		const ms = Math.max(0, total - this.#rest);
		const alone = this.#alone;
		if (alone) {
			alone.ms += ms;
			if (--alone.frames) return;
			this.#alone = null;
			const slow = this.#took.get(alone.id)?.slow ?? 0;
			this.#took.set(alone.id, { ms: alone.ms, slow: alone.ms > (slow > 1 ? QUICK : BUDGET) ? slow + 1 : 0 });
			return;
		}
		// Twice longer than they did: which one it is is known once each is drawn alone.
		if (ms > FRAME) {
			for (const id of new Set([...this.#drawn, ...this.#before])) {
				const late = (this.#late.get(id) ?? 0) + 1;
				this.#late.set(id, late % 2);
				if (late === 2) this.#took.delete(id);
			}
		}
		this.#before = this.#drawn;
		this.#drawn = [];
	}

	/** It begins, with these pages, each with its address: at another one, a tab's page is another page.
	 *  `others`: what else a frame takes isn't known, and it's asked first. */
	start(pages: Map<string, string>, others = false) {
		for (const [id, address] of this.#addresses) if (pages.get(id) !== address) this.#took.delete(id), this.#turns.delete(id);
		this.#addresses = pages;
		this.#alone = null;
		this.#drawn = [];
		this.#before = [];
		this.#late.clear();
		this.#rest = 0;
		this.#asking = others ? 'next' : null;
	}
}
