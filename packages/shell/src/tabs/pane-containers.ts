// What lets a heavy page follow the line between two panes, in WebKit: it computes the style of everything in a
// size container again each time its width changes, by a pixel and whether anything looks at it or not. Cards,
// stacks and tables that are containers, one in the other, and that's the whole page several times a frame. So
// while the line is dragged, the containers in a page aren't any more, and their rules are answered here, when an
// answer changes:
// - each `@container` rule that compares a width is put in a pair, for good: as it was, until a container says
//   `--sd-cq-N`; and for a container that says 1. A custom property is inherited, so an element reads its nearest
//   container's, as it does for the rule. Same place, same selectors: nothing else changes in the cascade.
// - a container keeps what it does to its layout, and says 1 or 0 for each of the rules something in it is for.
// - one that can't be answered for stays as it is: with `cqw` units in it, or a condition not read here.
// Chromium only computes what an answer changes: nothing of this there.
import { lengthsIn, UNITS, UNITS_IN_PROPERTY, UNITS_INLINE, answered, containerRules, selectorIn, sheetsOf, shadowRoots, type Rule, type Sheet } from './pane-queries.ts';

/** Whether a width answers a condition, `px` giving the size of its units. */
type Answer = (width: number, px: (unit: string) => number) => boolean;

/** A condition, read: null when it can't be, 'size' when only a container with a height can answer it (it stays one). */
export function readCondition(condition: string): Answer | 'size' | null {
	const text = condition.trim().toLowerCase();
	if (/(?:style|scroll-state)\(/.test(text)) return null;
	if (/\b(?:height|block-size|aspect-ratio|orientation)\b/.test(text)) return 'size';
	const tokens = text.match(/[()]|[<>]=?|=|:|[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?[a-z%]*|[a-z][\w-]*|\S/g) ?? [];
	let at = 0;
	const fail = (): never => { throw new Error('unread'); };
	const take = (token: string) => tokens[at] === token && !!++at;
	const length = (): ((px: (unit: string) => number) => number) => {
		const [, value, unit] = /^([+-]?[\d.]+(?:e[+-]?\d+)?)(px|rem|em)?$/.exec(tokens[at] ?? '') ?? fail();
		at++;
		if (!unit && Number(value)) fail();
		return (px) => Number(value) * (unit ? px(unit) : 1);
	};
	const compare = (op: string, a: number, b: number) => (op === '<' ? a < b : op === '<=' ? a <= b : op === '>' ? a > b : op === '>=' ? a >= b : a === b);
	const sign = () => (/^(?:[<>]=?|=)$/.test(tokens[at] ?? '') ? tokens[at++]! : fail());
	const feature = (): Answer => {
		const name = /^(min-|max-)?(?:width|inline-size)$/.exec(tokens[at] ?? '');
		if (name) {
			at++;
			if (take(':')) {
				const to = length();
				const op = name[1] === 'min-' ? '>=' : name[1] === 'max-' ? '<=' : '=';
				return (w, px) => compare(op, w, to(px));
			}
			if (name[1]) fail();
			if (tokens[at] === ')') return (w) => w !== 0;
			const op = sign();
			const to = length();
			return (w, px) => compare(op, w, to(px));
		}
		const from = length();
		const first = sign();
		if (!take('width') && !take('inline-size')) fail();
		if (tokens[at] === ')') return (w, px) => compare(first, from(px), w);
		const second = sign();
		const to = length();
		return (w, px) => compare(first, from(px), w) && compare(second, w, to(px));
	};
	const part = (): Answer => {
		if (!take('(')) fail();
		const answer = tokens[at] === '(' || tokens[at] === 'not' ? whole() : feature();
		if (!take(')')) fail();
		return answer;
	};
	const whole = (): Answer => {
		if (take('not')) {
			const answer = part();
			return (w, px) => !answer(w, px);
		}
		const parts = [part()];
		const word = tokens[at];
		if (word === 'and' || word === 'or') while (take(word)) parts.push(part());
		return word === 'or' ? (w, px) => parts.some((p) => p(w, px)) : (w, px) => parts.every((p) => p(w, px));
	};
	try {
		const answer = whole();
		return at === tokens.length ? answer : null;
	} catch {
		return null;
	}
}

/** A condition answered here: whose, and what its rules are for. */
interface Condition {
	name: string;
	answer: Answer;
	/** Where its answer changes. */
	lengths: Array<{ value: number; unit: string }>;
	selectors: Set<string>;
	/** One of them is for what's before or after an element, which looks at it first. */
	own: boolean;
}
/** Each once: its number is its custom property's, for as long as the page is there. */
const conditions: Condition[] = [];
const numbers = new Map<string, number>();
const OWN = '--sd-cq-';

/** A selector, for all that can come to match it without an element, a class or an attribute more: no state, nothing it
 *  isn't or has, nor what's beside it. */
export function loosened(selector: string): string {
	let out = '';
	/** Where what's being read for one element begins, in each parenthesis. */
	const starts = [0];
	const begin = () => void (starts[starts.length - 1] = out.length);
	/** After the bracket opened there. */
	const closed = (from: number) => {
		let deep = 0;
		for (let i = from; i < selector.length; i++) {
			const c = selector[i]!;
			if (c === '\\') i++;
			else if (c === '"' || c === "'") while (++i < selector.length && selector[i] !== c) selector[i] === '\\' && i++;
			else if (c === '(' || c === '[') deep++;
			else if ((c === ')' || c === ']') && !--deep) return i + 1;
		}
		return selector.length;
	};
	for (let i = 0; i < selector.length; ) {
		const rest = selector.slice(i);
		const between = /^\s*([>+~\s,])\s*/.exec(rest);
		if (between) {
			if (between[1] === '+' || between[1] === '~') out = out.slice(0, starts.at(-1));
			else out += between[1];
			begin();
			i += between[0].length;
			continue;
		}
		if (rest[0] === '\\') {
			out += rest.slice(0, 2);
			i += 2;
			continue;
		}
		if (rest[0] === '[') {
			const end = closed(i);
			out += selector.slice(i, end);
			i = end;
			continue;
		}
		const state = /^::?[\w-]+/.exec(rest)?.[0];
		if (state && !/^:(?:is|where|matches|-webkit-any|root)$/i.test(state)) {
			if (out.length === starts.at(-1)) out += '*';
			i += state.length;
			if (selector[i] === '(') i = closed(i);
			continue;
		}
		if (state) out += state;
		else out += rest[0];
		i += state?.length ?? 1;
		if (!state && rest[0] === '(') starts.push(out.length);
		if (!state && rest[0] === ')') starts.pop();
	}
	return out.trim() || '*';
}
const loose = (() => {
	const all = new Map<string, string>();
	return (selector: string) => all.get(selector) ?? (all.set(selector, loosened(selector)), all.get(selector)!);
})();

/** What keeps a container as it is: an element that needs its real width. */
interface Need {
	selector: string;
	/** The container it looks at; '' for the nearest one. */
	name: string;
	/** What's in the element can need it too: it has the unit in a custom property. */
	below?: boolean;
}

/** The pair in place of a rule, in one rule: what the app counts in the stylesheet stays where it is. False when it
 *  can't be made, and the rule is as it was. */
function pair(parent: { insertRule?: (rule: string, index: number) => number; deleteRule?: (index: number) => void; cssRules?: ArrayLike<Rule> }, index: number, name: string, answer: Answer, selector: string | undefined): boolean {
	const rule = parent.cssRules![index]!;
	const text = rule.cssText ?? '';
	const body = text.slice(text.indexOf('{'));
	// For the whole document wherever they're written: not twice.
	if (!parent.insertRule || !parent.deleteRule || /@(?:keyframes|font-face|property|-webkit-keyframes)\b/i.test(body)) return false;
	const key = `${name} ${rule.containerQuery}`;
	let n = numbers.get(key);
	if (n === undefined) numbers.set(key, (n = conditions.push({ name, answer, lengths: lengthsIn(rule.containerQuery!) ?? [], selectors: new Set(), own: false }) - 1));
	let added = false;
	try {
		parent.insertRule(`@media all { @container not ((style(${OWN}${n}: 1)) or (style(${OWN}${n}: 0))) { ${text} } @container style(${OWN}${n}: 1) ${body} }`, index + 1);
		added = true;
		// What can't be written as it was read is lost on the way: a shorthand with a `var()` and a part of it, in some versions.
		const [first, second] = Array.from(parent.cssRules![index + 1]!.cssRules ?? []);
		if (first?.cssRules?.[0]?.cssText !== text || second?.cssText?.slice(second.cssText.indexOf('{')) !== body) throw new Error('lost');
		parent.deleteRule(index);
		asked(second!, selector, [n]);
		return true;
	} catch {
		if (added) parent.deleteRule(index + 1);
		return false;
	}
}

/** What these conditions are asked for: what's in a rule. */
function asked(rule: Rule, selector: string | undefined, by: number[]) {
	for (const one of Array.from(rule.cssRules ?? [])) {
		const other = one.containerQuery?.match(/^style\(--sd-cq-(\d+): 1\)$/)?.[1];
		const to = one.containerQuery === undefined ? selectorIn(one, selector) : selector;
		if (one.style) {
			for (const n of by) {
				conditions[n]!.selectors.add(loose(to ?? '*'));
				conditions[n]!.own ||= !!to?.includes('::');
			}
		}
		asked(one, to, other ? [...by, Number(other)] : by);
	}
}

/** Puts a stylesheet's rules in pairs, and says what needs a container's real width. Throws when it can't be read.
 *  `ours`: false for one that code writes, and may hold the rules of. They stay as they are. */
export function pairRules(sheet: Sheet, ours = true): Need[] {
	const needs: Need[] = [];
	type Around = { selector?: string; own?: boolean; looks?: string; names: string[] };
	const walk = (parent: Sheet | Rule, around: Around) => {
		const rules = parent.cssRules!;
		for (let i = rules.length - 1; i >= 0; i--) {
			const rule = rules[i]!;
			if (rule.styleSheet) walk(rule.styleSheet, around);
			let { selector, own, looks, names } = around;
			if (rule.containerQuery !== undefined || rule.constructor.name === 'CSSContainerRule') {
				const query = rule.containerQuery ?? '';
				const name = rule.containerName ?? '';
				looks = looks === undefined || looks === name ? name : '';
				const answer = readCondition(query);
				if (query.includes(OWN)) own = true;
				else if (!answer) {
					// One about a custom property or a scroll doesn't look at the width.
					if (!/^(?:not )?\(?(?:style|scroll-state)\([^()]*\)\)?$/i.test(query)) names = [...names, name];
				} else if (answer !== 'size' && !own) {
					// The ones in it first: the pair is made from its text.
					walk(rule, { selector, looks, names });
					if (ours && pair(parent as Parameters<typeof pair>[0], i, name, answer, selector)) continue;
					own = true;
					names = [...names, name];
				}
			} else selector = selectorIn(rule, selector);
			if (rule.style) {
				const to = selector ?? '*';
				for (const name of names) needs.push({ selector: to, name });
				// `::before` and the others: WebKit asks `style()` for them with the style their element had before.
				if (looks !== undefined && to.includes('::')) needs.push({ selector: to, name: looks });
				const css = rule.style.cssText;
				if (UNITS.test(css)) needs.push({ selector: to, name: '', below: UNITS_IN_PROPERTY.test(css) });
			}
			if (rule.cssRules?.length) walk(rule, { selector, own, looks, names });
		}
	};
	walk(sheet, { names: [] });
	return needs;
}

/** Whether a stylesheet comes from a file, or from the text of its element. Else it's written rule by rule. */
const fromText = ({ ownerNode: owner }: Sheet) => !!owner && (owner.nodeName.toLowerCase() === 'link' || !!owner.textContent?.trim());
/** Throws when a stylesheet can't be read, before any of them is changed. */
function readable({ cssRules: rules }: Sheet) {
	for (let i = 0; i < rules.length; i++) if (rules[i]!.styleSheet) readable(rules[i]!.styleSheet!);
}
const stateOf = (sheet: Sheet) => [sheet.cssRules.length, sheet.cssRules[sheet.cssRules.length - 1]];
const sameState = (a: unknown[], b: unknown[] | undefined) => !!b && a.every((part, i) => part === b[i]);

/** What each stylesheet needs, its rules in pairs. Done again when it has a rule more or less. */
const paired = new WeakMap<Sheet, { state: unknown[]; needs: Need[] }>();
/** Null when one can't be read: what it asks of a container can't be known. */
function needsOf(sheets: Sheet[]): Need[] | null {
	const all: Need[] = [];
	try {
		const now = sheets.filter((sheet) => !sheet.disabled);
		for (const sheet of now) if (!sameState(stateOf(sheet), paired.get(sheet)?.state)) readable(sheet);
		for (const sheet of now) {
			let last = paired.get(sheet);
			const ours = fromText(sheet);
			// One that code writes can have changed without a rule more or less.
			if (!ours || !sameState(stateOf(sheet), last?.state)) {
				const needs = pairRules(sheet, ours);
				paired.set(sheet, (last = { state: stateOf(sheet), needs }));
			}
			all.push(...last!.needs);
		}
	} catch {
		return null;
	}
	return all;
}

/** What a size container does to its own layout, kept without being one. Null where it can't be done: not WebKit,
 *  or one that doesn't answer `style()`. Asked once, in a shadow root: nothing of the page is computed again. */
let engine: { contain: string; apart: boolean } | null | undefined;
function askEngine(): NonNullable<typeof engine> | null {
	if (/Chrom(?:e|ium)\//.test(navigator.userAgent)) return null;
	const host = document.createElement('div');
	host.style.cssText = 'position:absolute;left:0;top:0;width:9px;visibility:hidden';
	const root = host.attachShadow({ mode: 'open' });
	root.innerHTML = `<div style="container-type:inline-size;margin-left:5px;${OWN}a:1"><i></i></div>`;
	const style = document.createElement('style');
	style.textContent = `i{position:absolute;left:0;width:1px;height:1px}@container style(${OWN}a:1){i{width:2px}}@container not ((style(${OWN}a:1)) or (style(${OWN}a:0))){i{height:3px}}`;
	root.prepend(style);
	document.body.append(host);
	const box = root.querySelector('i')!.getBoundingClientRect();
	const at = host.getBoundingClientRect();
	host.remove();
	if (box.width !== 2 || box.height !== 1) return null;
	// Earlier versions have `layout` in it: what's `absolute` in a container is placed from it.
	const layout = box.left - at.left === 5;
	return { contain: layout ? 'inline-size layout style' : 'inline-size style', apart: !layout };
}

interface Held {
	css: CSSStyleDeclaration;
	names: string[];
	/** Its inline style before, and as written here since. */
	before: string;
	written: string;
	/** What it has in place of its type, and that as the browser writes it. */
	stand: string;
	stood: Array<[name: string, value: string]>;
	/** Whether it can have `align-content` from here, and whether it has. */
	free: boolean;
	aligned: boolean;
	/** The conditions something in it is for, and their answers. */
	asks: Set<number>;
	answers: Map<number, boolean>;
	/** Its width as last read, rounded, padding included. */
	rough: number;
	/** When it was read, and its font's size then, where that counts. */
	read: number;
	ems: boolean;
	em: string;
	/** An answer changes within a pixel of it. */
	near: boolean;
	/** The page has changed its style too. */
	mixed: boolean;
}

const number = (value: string) => parseFloat(value) || 0;

/** The containers of a page, answered for here until `stop()`. Null when they can't be. */
export function holdContainers(page: HTMLElement): { sync: () => void; stop: () => void } | null {
	engine ??= askEngine();
	if (!engine) return null;
	const { contain, apart } = engine;
	const held = new Map<HTMLElement, Held>();
	const rootStyle = getComputedStyle(document.documentElement);
	let rem = number(rootStyle.fontSize);
	let view = '';
	/** Rules have had other answers since: anything can have another padding. */
	let turn = 0;
	/** The stylesheets, as they were last read, and when they were last looked at. */
	let sheets: Array<[sheet: Sheet, disabled: boolean | undefined, state: unknown[]]> = [];
	let looked: unknown;
	/** What needs a container's real width, as one selector, and what each condition is for. */
	let users = '';
	let asking: Array<{ n: number; selector: string }> = [];
	/** Those of `users` seen so far. */
	const known = new WeakSet<Element>();

	const typeOf = (el: Element) => (answered.has(el) ? 'inline-size' : getComputedStyle(el).containerType);
	const namesOf = (css: CSSStyleDeclaration) => (!css.containerName || css.containerName === 'none' ? [] : css.containerName.split(/\s+/));

	const matches = (el: Element, selector: string) => {
		try {
			return el.matches(selector);
		} catch {
			return false;
		}
	};
	const valid = (selector: string) => {
		try {
			return page.matches(selector) || true;
		} catch {
			return false;
		}
	};
	/** The containers of the page taken over, save those something needs. Then those in what came in (`roots`), and
	 *  what needs one in what has changed (`touched`). False when the stylesheets can't be read. */
	function take(roots: HTMLElement[] = [page], touched: HTMLElement[] = []): boolean {
		const whole = roots[0] === page;
		const list = [...sheetsOf([document])];
		const needs = needsOf(list);
		if (!needs) return false;
		if (whole) {
			sheets = list.map((sheet) => [sheet, sheet.disabled, sheet.disabled ? [] : stateOf(sheet)]);
			users = [...new Set(needs.filter((need) => need.selector !== '*').map((need) => loose(need.selector))), UNITS_INLINE].filter(valid).join();
			asking = conditions.map(({ selectors }, n) => ({ n, selector: [...selectors].every(valid) ? [...selectors].join() : '*' })).filter(({ selector }) => selector);
			// An attribute can make something match, where a selector has it.
			const named = [users, ...asking.map(({ selector }) => selector)].flatMap((selector) => [...selector.matchAll(/(?:^|[^\\])\[\s*([\w-]+)/g)].map(([, name]) => name!));
			observer.observe(page, { subtree: true, childList: true, attributes: true, attributeFilter: [...new Set(['class', 'style', 'id', ...named])] });
		}
		const found = new Map<Element, string[]>();
		const all = whole ? [...page.querySelectorAll('*')] : roots.flatMap((root) => [root, ...root.querySelectorAll('*')]);
		const kept = new Set<Element>();
		for (const el of all) {
			const type = typeOf(el);
			if (!type || type === 'normal') continue;
			const css = getComputedStyle(el);
			found.set(el, namesOf(css));
			// With its height too; or not a box that can be one.
			if (type !== 'inline-size' || !(el instanceof HTMLElement) || css.writingMode !== 'horizontal-tb' || /^(?:inline|contents|none|ruby.*|table(?!-cell|-caption).*)$/.test(css.display)) kept.add(el);
		}
		if (!found.size && !held.size) return true;
		const both = [...new Set([...found.keys(), ...held.keys()])];
		const namesIn = (el: Element) => found.get(el) ?? held.get(el as HTMLElement)?.names ?? handed.get(el);
		const containing = (el: Element | null, name: string) => {
			for (; el && el !== page; el = el.parentElement) {
				const names = namesIn(el);
				if (names && (!name || names.includes(name))) return el;
			}
			return null;
		};
		const keep = (el: Element, name = '', below = false) => {
			const own = containing(el.parentElement, name);
			if (own) kept.add(own);
			if (below) for (const c of both) if (el.contains(c)) kept.add(c);
		};
		const need = (el: Element, { selector, name, below }: Need) => {
			keep(el, name, below || el === document.documentElement);
			// What's before or after an element looks at it first.
			if (selector.includes('::') && namesIn(el)) kept.add(el);
		};
		if (whole) {
			for (const one of needs) {
				let those: Iterable<Element>;
				try {
					those = one.selector === '*' ? [document.documentElement] : (one.below ? document : page).querySelectorAll(loose(one.selector));
				} catch {
					those = [document.documentElement];
				}
				for (const el of those) need(el, one), known.add(el);
			}
			for (const el of page.querySelectorAll(UNITS_INLINE)) keep(el, '', true), known.add(el);
		} else {
			// What needs one now: in what has changed, or anywhere, from what's beside it or in it.
			const late = [...page.querySelectorAll(users)].filter((el) => !known.has(el) || roots.some((root) => root.contains(el)) || touched.some((root) => root.contains(el)));
			for (const el of late) {
				for (const one of needs) if (one.selector === '*' || matches(el, loose(one.selector))) need(el, one);
				if (el.matches(UNITS_INLINE)) keep(el, '', true);
				known.add(el);
			}
			// What came in under something that has the unit for all that's in it.
			const below = found.size ? needs.filter((one) => one.below) : [];
			for (const root of below.length ? roots : []) {
				for (let el = root.parentElement; el; el = el.parentElement) {
					if (below.some((one) => one.selector === '*' || matches(el!, loose(one.selector)))) for (const c of found.keys()) if (root.contains(c)) kept.add(c);
				}
			}
		}
		// A component that doesn't show its styles, or whose own look at a container: all those it's in, and itself.
		for (const el of all) {
			if (!el.shadowRoot && (!el.localName.includes('-') || el.localName === 'svelte-css-wrapper')) continue;
			const trees = el.shadowRoot && [el.shadowRoot, ...(shadowRoots(el.shadowRoot) ?? [])];
			if (trees && shadowRoots(el.shadowRoot!) && containerRules(sheetsOf(trees))?.length === 0 && !trees.some((tree) => tree.querySelector(UNITS_INLINE))) continue;
			for (let c = containing(el, ''); c; c = containing(c.parentElement, '')) kept.add(c);
		}
		for (const el of kept) {
			const names = namesIn(el);
			const asks = held.get(el as HTMLElement)?.asks ?? [];
			if (held.has(el as HTMLElement)) release(el as HTMLElement);
			if (names) handed.set(el, names);
			for (const n of asks) natively(el, n);
		}
		for (const [el, names] of found) if (!kept.has(el) && !answered.has(el) && !handed.has(el)) hold(el as HTMLElement, names);
		// Which conditions each has to answer: those of what it's the container of.
		const nearest = new Map<string, Map<Element | null, Element | null>>();
		const ask = (el: Element, n: number) => {
			const { name, own } = conditions[n]!;
			let of = nearest.get(name);
			if (!of) nearest.set(name, (of = new Map()));
			const parent = el.parentElement;
			let c = of.get(parent);
			if (c === undefined) of.set(parent, (c = containing(parent, name)));
			for (const one of own && namesIn(el) ? [c, el] : [c]) {
				const h = one && held.get(one as HTMLElement);
				if (h && !h.asks.has(n)) h.asks.add(n), (h.rough = NaN), (h.ems ||= conditions[n]!.lengths.some(({ unit }) => unit === 'em'));
				else if (one && !h) natively(one, n);
			}
		};
		if (whole) for (const { n, selector } of asking) for (const el of page.querySelectorAll(selector)) ask(el, n);
		else {
			const any = asking.map(({ selector }) => selector).join();
			const changed = new Set(any ? [...roots, ...touched].flatMap((root) => [...(root.matches(any) ? [root] : []), ...root.querySelectorAll(any)]) : []);
			for (const el of changed) for (const { n, selector } of asking) if (el.matches(selector)) ask(el, n);
		}
		return true;
	}

	/** Those that stay as they are, with their names. */
	const handed = new Map<Element, string[]>();
	/** One that stays a container: what it's in doesn't answer for it. */
	const natively = (el: Element, n: number) => (el as HTMLElement).style.setProperty(`${OWN}${n}`, 'initial');

	function hold(el: HTMLElement, names: string[]) {
		const css = getComputedStyle(el);
		held.set(el, { css, names, before: el.style.cssText, written: '', stand: '', stood: [], free: css.alignContent === 'normal', aligned: false, asks: new Set(), answers: new Map(), rough: NaN, read: -1, ems: false, em: '', near: false, mixed: false });
		answered.add(el);
	}

	/** What a container does to its layout, without being one. */
	function standIn({ contain: had }: CSSStyleDeclaration): string {
		const has = had && had !== 'none' ? had.replace('content', 'layout paint style').split(' ') : [];
		const all = has.includes('strict') ? has : [...new Set([...has, ...contain.split(' ')])].filter((part) => part !== 'inline-size' || !has.includes('size'));
		return `container-type:normal!important;contain:${all.join(' ')}!important`;
	}
	/** Its margins aren't its children's: what `align-content` also does to a block. Not to a grid, which one can become. */
	const isBlock = ({ display }: CSSStyleDeclaration) => apart && /^(?:block|list-item|table-cell|table-caption)$/.test(display);

	/** Its content's width, as precisely as a container's. */
	function widthOf(el: HTMLElement, { css }: Held): number {
		if (!css.width.endsWith('px')) return NaN; // no box
		const sides = number(css.paddingLeft) + number(css.paddingRight);
		const borders = number(css.borderLeftWidth) + number(css.borderRightWidth);
		if (css.boxSizing !== 'border-box') return number(css.width);
		const bar = el.offsetWidth - el.clientWidth - borders;
		return number(css.width) - sides - borders - (bar >= 1 ? Math.round(bar) : 0);
	}

	/** The answers of each container at the width it has. Whether one has changed. */
	function answer(): boolean {
		// Everything laid out first: for a width alone WebKit does less, and what's in a real container can keep an earlier style.
		page.getBoundingClientRect();
		// The window can change it, as it's resized.
		const size = number(rootStyle.fontSize);
		if (size !== rem) (rem = size), turn++;
		if (view !== (view = `${innerWidth} ${innerHeight}`)) turn++;
		// Read first, then written: laid out once.
		const changed: Array<[el: HTMLElement, h: Held, now: number[], align: boolean]> = [];
		for (const [el, h] of held) {
			// Taken out of the page: it's nobody's, and can come back.
			if (!page.contains(el)) {
				release(el);
				continue;
			}
			const rough = el.clientWidth;
			const font = h.ems ? h.css.fontSize : '';
			if (rough === h.rough && h.read === turn && font === h.em && !h.near) continue;
			const width = widthOf(el, h);
			h.rough = rough;
			h.read = turn;
			h.em = font;
			if (h.aligned && !wrote(el, 'align-content', 'start')) h.free = h.aligned = false; // the page's, now
			// A fraction of a pixel isn't in `rough`: read again each time where one can matter.
			h.near = false;
			let em: number | undefined;
			const px = (unit: string) => (unit === 'px' ? 1 : unit === 'rem' ? rem : (em ??= number(h.css.fontSize)));
			const now: number[] = [];
			for (const n of h.asks) {
				const { answer, lengths } = conditions[n]!;
				// Nothing drawn: nothing to answer, as for a container without a box.
				const yes = !Number.isNaN(width) && answer(width, px);
				h.near ||= width < 1 || lengths.some(({ value, unit }) => Math.abs(value * px(unit) - width) < 1);
				if (h.answers.get(n) !== yes) h.answers.set(n, yes), now.push(n);
			}
			if (!h.written) h.stand = standIn(h.css);
			const align = h.free && isBlock(h.css);
			if (now.length || !h.written || align !== h.aligned) changed.push([el, h, now, align]);
		}
		for (const [el, h, now, align] of changed) {
			if (h.written) {
				h.mixed ||= el.style.cssText !== h.written;
				for (const n of now) el.style.setProperty(`${OWN}${n}`, h.answers.get(n) ? '1' : '0');
				if (align && !h.aligned) el.style.setProperty('align-content', 'start', 'important');
				else if (!align && h.aligned) back(el, h.before, ['align-content']);
			} else {
				const own = now.map((n) => `${OWN}${n}:${h.answers.get(n) ? 1 : 0}`);
				el.style.cssText = `${h.before};${own.join(';')};${h.stand}${align ? ';align-content:start!important' : ''}`;
				h.stood = ['container-type', 'contain'].map((name) => [name, el.style.getPropertyValue(name)]);
			}
			h.aligned = align;
			h.written = el.style.cssText;
		}
		if (changed.length) turn++;
		return changed.length > 0;
	}
	/** Whether a stylesheet came, went or changed, once a frame. */
	const stale = () => {
		if (looked === (looked = document.timeline.currentTime)) return false;
		const now = [...sheetsOf([document])];
		try {
			return now.length !== sheets.length || now.some((sheet, i) => sheet !== sheets[i]![0] || sheet.disabled !== sheets[i]![1] || (!sheet.disabled && !sameState(stateOf(sheet), sheets[i]![2])));
		} catch {
			return true;
		}
	};
	const sync = () => {
		if (over) return;
		if (stale() && !take()) return stop();
		if (!held.size) return;
		// One in another: the outer one's answers can change the inner one's width.
		for (let i = 0; i < 12 && answer(); i++);
	};

	let over = false;
	function stop() {
		over = true;
		observer.disconnect();
		for (const el of [...held.keys()]) release(el);
		for (const el of handed.keys()) unnamed(el as HTMLElement);
		handed.clear();
	}

	function release(el: HTMLElement) {
		const { before, written, mixed, stood, aligned } = held.get(el)!;
		held.delete(el);
		answered.delete(el);
		if (!written) return;
		if (!mixed && el.style.cssText === written) return before ? void (el.style.cssText = before) : el.removeAttribute('style');
		// The page has changed it meanwhile: only what's from here goes, where it's still there.
		back(el, before, [...stood, ...(aligned ? [['align-content', 'start'] as const] : [])].filter(([name, value]) => wrote(el, name, value)).map(([name]) => name));
		unnamed(el);
	}
	/** Whether a declaration is still the one from here. */
	const wrote = ({ style }: HTMLElement, name: string, value: string) => style.getPropertyPriority(name) === 'important' && style.getPropertyValue(name) === value;
	/** These, as the page had them. */
	function back(el: HTMLElement, before: string, names: string[]) {
		const was = document.createElement('i').style;
		was.cssText = before;
		for (const name of names) el.style.setProperty(name, was.getPropertyValue(name), was.getPropertyPriority(name));
	}
	function unnamed(el: HTMLElement | SVGElement) {
		for (const name of [...el.style]) if (name.startsWith(OWN)) el.style.removeProperty(name);
		if (!el.style.length) el.removeAttribute('style');
	}

	// What the page does meanwhile, before it's drawn.
	const observer = new MutationObserver((records) => {
		const came = new Set<HTMLElement>();
		const touched = new Set<HTMLElement>();
		let less = false;
		for (const { type, target, addedNodes, removedNodes, attributeName } of records) {
			if (type === 'childList') {
				addedNodes.forEach((node) => node instanceof HTMLElement && page.contains(node) && came.add(node));
				less ||= removedNodes.length > 0;
			} else if (!(target instanceof HTMLElement) || !page.contains(target)) continue;
			// Styles written from here; the page's own is its size, at each frame.
			else if (attributeName === 'style' && (target === page || handed.has(target))) continue;
			else if (held.has(target)) {
				const h = held.get(target)!;
				// Its style written again by the page, without what's from here; or a class: one still, or not any more.
				if (attributeName === 'style' && target.style.containerType === 'normal') {
					if (target.style.cssText !== h.written) h.rough = NaN; // its padding, for one
					continue;
				}
				release(target);
				came.add(target);
			} else if (!handed.has(target) && /size/.test(getComputedStyle(target).containerType ?? '')) came.add(target);
			else touched.add(target);
		}
		// Taken out of the page: it can come back anywhere.
		if (less) for (const el of handed.keys()) if (!page.contains(el)) handed.delete(el), unnamed(el as HTMLElement);
		if (touched.size) turn++; // what's in it can have another padding
		const outer = (all: Set<HTMLElement>) => [...all].filter((el) => ![...all].some((other) => other !== el && other.contains(el)));
		if ((came.size || (touched.size && held.size)) && !take(outer(came), outer(touched))) return stop();
		sync();
	});

	if (!take()) return null;
	looked = document.timeline.currentTime;
	sync();
	return { sync, stop };
}
