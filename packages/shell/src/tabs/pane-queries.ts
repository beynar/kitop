// What in a page looks at the width of its pane: `@container` rules and `cqw` units. WebKit computes the
// style of everything in a size container again each time its width changes, by a pixel and whether
// anything looks at it or not. So while the line between two panes is dragged, a page's container keeps
// its width until something in the page would see the difference.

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
}

/** The parts of the CSSOM read here. */
interface Rule {
	selectorText?: string;
	style?: { cssText: string };
	cssRules?: ArrayLike<Rule>;
	styleSheet?: Sheet | null;
	containerName?: string;
	containerQuery?: string;
	/** Of `@scope`. */
	start?: string | null;
}
interface Sheet {
	disabled?: boolean;
	cssRules: ArrayLike<Rule>;
}

const UNITS = /\dcq(?:w|i|min|max)\b/i;
/** In a custom property, for whoever reads it. */
const UNITS_IN_PROPERTY = /(?:^|[\s;])--[^:;]+:[^;]*\dcq(?:w|i|min|max)\b/i;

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
			// In `@scope`, what a selector is for depends on where: anything.
			else if (rule.start !== undefined) selector = '*';
			else if (rule.selectorText !== undefined) {
				const own = rule.selectorText;
				selector =
					selector === undefined ? own
					: selector === '*' ? '*'
					: own.includes('&') ? own.replaceAll('&', `:is(${selector})`)
					: `:is(${selector}) :is(${own})`;
			}
			if (rule.style) {
				// Without a selector: declarations in a nested rule, or a keyframe, for anything.
				const to = selector ?? '*';
				for (const c of containers) found.push({ selector: to, ...c });
				const css = rule.style.cssText;
				if (UNITS.test(css)) found.push({ selector: UNITS_IN_PROPERTY.test(css) ? '*' : to, name: '', lengths: null });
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

/** The widths (px) of `container` at which something in it changes. Null: at every one. */
export function widthsSeen(container: Element, rules: ContainerRule[] | null): number[] | null {
	if (!rules || container.querySelector('[style*="cqw" i], [style*="cqi" i], [style*="cqm" i]')) return null;
	const known = new Map<Element, boolean>();
	/** Whether `container` is the size container its parent is in. */
	const inIt = (el: Element): boolean => {
		const parent = el.parentElement;
		if (!parent || parent === container) return !!parent;
		let answer = known.get(parent);
		if (answer === undefined) known.set(parent, (answer = !getComputedStyle(parent).containerType?.includes('size') && inIt(parent)));
		return answer;
	};
	const applies = (rule: ContainerRule) => {
		if (rule.name && rule.name !== PANE_CONTAINER) return false;
		if (rule.selector === '*') return true;
		try {
			// A pseudo-element isn't found: its element is.
			const elements = container.querySelectorAll(rule.selector.replace(/::[\w-]+(?:\([^)]*\))?/g, '') || '*');
			return rule.name ? elements.length > 0 : [...elements].some(inIt);
		} catch {
			return true;
		}
	};
	const size = (el: Element) => parseFloat(getComputedStyle(el).fontSize);
	const px: Record<string, number> = { px: 1, rem: size(document.documentElement), em: size(container) };
	const widths = new Set<number>();
	for (const rule of rules) {
		if (rule.lengths?.every((l) => widths.has(l.value * px[l.unit]!)) || !applies(rule)) continue;
		if (!rule.lengths) return null;
		for (const l of rule.lengths) widths.add(l.value * px[l.unit]!);
	}
	return [...widths];
}

/** Whether something seen at these widths changes from one width to another. */
export const crosses = (from: number, to: number, widths: number[]): boolean => widths.some((w) => from < w !== to < w || from > w !== to > w);
