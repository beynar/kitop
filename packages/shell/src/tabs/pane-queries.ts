// What in a page looks at the width of its pane: `@container` rules and `cqw` units. WebKit computes the
// style of everything in a size container again each time its width changes, by a pixel and whether
// anything looks at it or not. So while the line between two panes is dragged, a page's container keeps
// its width until something in the page would see the difference. The page goes on living meanwhile, so
// it's looked at again when it changes, and where it can't be known every width counts.

/** The name of the size container each page is in. */
export const PANE_CONTAINER = 'kitop-pane';

/** A rule that looks at a container. */
export interface ContainerRule {
	/** The elements it's for. */
	selector: string;
	/** The container's name; '' for the nearest one. */
	name: string;
	/** What it compares the width with. Null: every width counts (`cqw`, or a condition not read here). */
	lengths: Array<{ value: number; unit: string }> | null;
	/** `cqw` in a custom property: what sets it, for what's in there to read. */
	from?: string;
}

/** The parts of the CSSOM read here. */
export interface Rule {
	/** The one property every CSSRule has, so that TypeScript takes one for this. */
	cssText?: string;
	selectorText?: string;
	style?: { cssText: string };
	cssRules?: ArrayLike<Rule>;
	styleSheet?: Sheet | null;
	containerName?: string;
	containerQuery?: string;
	/** Of `@scope`. */
	start?: string | null;
}
export interface Sheet {
	disabled?: boolean;
	cssRules: ArrayLike<Rule>;
	/** Its `<style>` or `<link>`; none for one made by code. */
	ownerNode?: { nodeName: string; textContent: string | null } | null;
}
interface Tree {
	styleSheets: ArrayLike<Sheet>;
	adoptedStyleSheets?: ArrayLike<Sheet>;
}

export const UNITS = /\dcq(?:w|i|min|max)\b/i;
/** In a custom property, for whoever reads it. */
export const UNITS_IN_PROPERTY = /(?:^|[\s;])--[^:;]+:[^;]*\dcq(?:w|i|min|max)\b/i;

/** The lengths of a condition: between two of them, its answer doesn't change. */
export function lengthsIn(condition: string): ContainerRule['lengths'] {
	// calc(), var()…: `and (` has a space, a function doesn't.
	if (/[\w-]\(/.test(condition.replace(/\b(?:style|scroll-state)\(/gi, '('))) return null;
	const lengths: Array<{ value: number; unit: string }> = [];
	// No lookbehind: Safari before 16.4 would refuse the whole file.
	for (const [, value, unit] of condition.matchAll(/(?:^|[^\w.-])([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)([a-z]*)/gi)) {
		if (!unit) continue; // a ratio, or 0
		if (!/^(?:px|rem|em)$/i.test(unit)) return null;
		lengths.push({ value: Number(value), unit: unit.toLowerCase() });
	}
	return lengths;
}

/** What a rule in another is for: `selector`, what that one is for. */
export function selectorIn(rule: Rule, selector: string | undefined): string | undefined {
	// In `@scope`, what a selector is for depends on where: anything.
	if (rule.start !== undefined) return '*';
	const own = rule.selectorText;
	return (
		own === undefined ? selector
		: selector === undefined ? own
		: selector === '*' ? '*'
		: own.includes('&') ? own.replaceAll('&', `:is(${selector})`)
		: `:is(${selector}) :is(${own})`
	);
}

/** The containers a drag has taken over (pane-containers.ts): still one for what's in them. */
export const answered = new WeakSet<Element>();

/** The rules that look at a container. Null when they can't all be read (another site's stylesheet). */
export function containerRules(sheets: Iterable<Sheet>): ContainerRule[] | null {
	const found: ContainerRule[] = [];
	type Around = { selector?: string; containers: Array<Pick<ContainerRule, 'name' | 'lengths'>> };
	const walk = (rules: ArrayLike<Rule>, around: Around) => {
		for (let i = 0; i < rules.length; i++) {
			const rule = rules[i]!;
			if (rule.styleSheet) walk(rule.styleSheet.cssRules, around);
			let { selector, containers } = around;
			// A web view too old to say what the condition is.
			if (rule.containerQuery === undefined && rule.constructor.name === 'CSSContainerRule') throw new Error('unread');
			if (rule.containerQuery !== undefined) containers = [...containers, { name: rule.containerName ?? '', lengths: lengthsIn(rule.containerQuery) }];
			else selector = selectorIn(rule, selector);
			if (rule.style) {
				// Without a selector: declarations in a nested rule, or a keyframe, for anything.
				const to = selector ?? '*';
				for (const c of containers) found.push({ selector: to, ...c });
				const css = rule.style.cssText;
				if (UNITS.test(css)) found.push(UNITS_IN_PROPERTY.test(css) ? { selector: '*', name: '', lengths: null, from: to } : { selector: to, name: '', lengths: null });
			}
			if (rule.cssRules?.length) walk(rule.cssRules, { selector, containers });
		}
	};
	try {
		for (const sheet of sheets) if (!sheet.disabled) walk(sheet.cssRules, { containers: [] });
	} catch {
		return null;
	}
	return found;
}

export const UNITS_INLINE = '[style*="cqw" i], [style*="cqi" i], [style*="cqm" i]';
/** Whether it can be for a page's container: the nearest one, or by its name. */
const forPane = (rule: ContainerRule) => !rule.name || rule.name === PANE_CONTAINER;

/** The stylesheets of these documents and shadow roots, each once: components share theirs. */
export const sheetsOf = (trees: Iterable<Tree>): Set<Sheet> => new Set([...trees].flatMap((tree) => [...Array.from(tree.styleSheets), ...Array.from(tree.adoptedStyleSheets ?? [])]));

/** The shadow roots in `node`, whose styles the document's don't include. Null when one may be closed.
 *  `<svelte-css-wrapper>` isn't a custom element: Svelte puts it around a component given a `--color`. */
export function shadowRoots(node: ParentNode): ShadowRoot[] | null {
	const roots: ShadowRoot[] = [];
	for (const el of node.querySelectorAll('*')) {
		if (el.shadowRoot) {
			const inner = shadowRoots(el.shadowRoot);
			if (!inner) return null;
			roots.push(el.shadowRoot, ...inner);
		} else if (el.localName.includes('-') && el.localName !== 'svelte-css-wrapper') return null; // a custom element that doesn't show its own
	}
	return roots;
}

/** The widths (px) of `container` at which something in it can change. Null: at every one. `roots`: its shadow roots. */
export function widthsSeen(container: Element, roots: ShadowRoot[] | null = shadowRoots(container), read: typeof containerRules = containerRules): number[] | null {
	const rules = read(sheetsOf([document]));
	const inside = roots && read(sheetsOf(roots));
	if (!rules || !inside || inside.some((rule) => forPane(rule) && !rule.lengths)) return null;
	if ([container, ...roots].some((tree) => tree.querySelector(UNITS_INLINE))) return null;
	const known = new Map<Element, boolean>();
	/** Whether `container` is the size container its parent is in. */
	const inIt = (el: Element): boolean => {
		const parent = el.parentElement;
		if (!parent || parent === container) return !!parent;
		let answer = known.get(parent);
		if (answer === undefined) known.set(parent, (answer = !answered.has(parent) && !getComputedStyle(parent).containerType?.includes('size') && inIt(parent)));
		return answer;
	};
	const applies = (rule: ContainerRule) => {
		const plain = (selector: string) => selector.replace(/::[\w-]+(?:\([^)]*\))?/g, '') || '*';
		if (rule.selector === '*' && (!rule.from || rule.from === '*')) return true;
		try {
			// For what's in there: not the page, when it's in a container of its own or nowhere.
			if (rule.from) return [...document.querySelectorAll(plain(rule.from))].some((el) => el.contains(container) || (container.contains(el) && inIt(el)));
			// A pseudo-element isn't found: its element is.
			const elements = container.querySelectorAll(plain(rule.selector));
			return rule.name ? elements.length > 0 : [...elements].some(inIt);
		} catch {
			return true;
		}
	};
	const size = (el: Element) => parseFloat(getComputedStyle(el).fontSize);
	const px: Record<string, number> = { px: 1, rem: size(document.documentElement), em: size(container) };
	const widths = new Set<number>();
	for (const rule of [...rules, ...inside]) {
		if (!forPane(rule)) continue;
		// Whether it's for something in the page or not: a class set during the drag is all it takes, and a
		// few widths more cost little.
		if (rule.lengths) for (const l of rule.lengths) widths.add(l.value * px[l.unit]!);
		else if (applies(rule)) return null;
	}
	return [...widths];
}

/** What each stylesheet holds, from a drag to the next. Reading them all takes longer than a frame has: each
 *  is read again only once it's turned on or off, or has a rule more or less. A rule changed in place isn't
 *  seen: what it's for has an earlier width until the line is let go. */
const known = new WeakMap<Sheet, { state: unknown[]; rules: ContainerRule[] | null }>();

/**
 * The widths each page sees, while a line is dragged. They're looked for again at the next frame when
 * something that counts has changed, and `changed` is called. A page seen at every width once stays so.
 */
export function watchWidths(containers: Map<string, Element>, changed: () => void): { seen: (id: string) => number[] | null; stop: () => void } {
	const seen = new Map<string, number[] | null>();
	let trees: Tree[] = [];
	let frame = 0;
	let dirty = false;
	/** What `rem` and `em` are: the window can change them, as it's resized. */
	let fonts = '';
	const fontsNow = () => [document.documentElement, ...containers.values()].map((el) => getComputedStyle(el).fontSize).join();
	const read: typeof containerRules = (sheets) => {
		const all: ContainerRule[] = [];
		for (const sheet of sheets) {
			let list: ArrayLike<Rule> | undefined;
			try {
				list = sheet.cssRules;
			} catch { /* another site's */ }
			const state = [sheet.disabled, list?.length, list?.[list.length - 1]];
			let last = known.get(sheet);
			if (!last || state.some((part, i) => part !== last!.state[i])) {
				known.set(sheet, (last = { state, rules: containerRules([sheet]) }));
				dirty = true;
			}
			if (!last.rules) return null;
			all.push(...last.rules);
		}
		return all;
	};
	const observer = new MutationObserver((records) => {
		// A page sets sizes and positions of its own as it's resized: only new elements and `cqw` count.
		dirty ||= records.some(({ type, target, addedNodes }) => (type === 'childList' ? [...addedNodes].some((node) => node.nodeType === 1) : UNITS.test((target as Element).getAttribute('style') ?? '')));
	});
	const look = () => {
		trees = [document];
		for (const [id, container] of containers) {
			if (seen.get(id) === null) continue;
			const roots = shadowRoots(container);
			for (const tree of [container, ...(roots ?? [])]) observer.observe(tree, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] });
			trees.push(...(roots ?? []));
			seen.set(id, widthsSeen(container, roots, read));
		}
		fonts = fontsNow();
		dirty = false;
	};
	const again = () => {
		if (![...seen.values()].some(Boolean)) return; // each at every width: nothing left to look for
		frame = requestAnimationFrame(again);
		const rules = read(sheetsOf(trees));
		// The second: a rule for every width, for nothing yet. A class or `:hover` is all it takes.
		if (!dirty && fonts === fontsNow() && !rules?.some((rule) => forPane(rule) && !rule.lengths)) return;
		look();
		changed();
	};
	look();
	again();
	return {
		seen: (id) => seen.get(id) ?? null,
		stop() {
			cancelAnimationFrame(frame);
			observer.disconnect();
		},
	};
}

/** Whether something seen at these widths changes from one width to another. */
export const crosses = (from: number, to: number, widths: number[]): boolean => widths.some((w) => from < w !== to < w || from > w !== to > w);
