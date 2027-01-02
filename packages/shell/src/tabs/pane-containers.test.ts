// The conditions answered here instead of by the browser, and the rules put in pairs for it. (In a page:
// examples/panes/tests/retain.test.ts.)
import { expect, test } from "bun:test";
import { loosened, pairRules, readCondition } from "./pane-containers.ts";

const px = (unit: string) => ({ px: 1, rem: 16, em: 20 })[unit]!;
const answers = (condition: string, ...widths: number[]) => {
  const answer = readCondition(condition);
  return typeof answer === "function" ? widths.map((w) => answer(w, px)) : answer;
};

test("a condition's answer, at a width", () => {
  expect(answers("(min-width: 300px)", 299.9, 300, 301)).toEqual([false, true, true]);
  expect(answers("(max-width:20rem)", 320, 320.1)).toEqual([true, false]);
  expect(answers("(width: 10em)", 200, 201)).toEqual([true, false]);
  expect(answers("(inline-size > 300px)", 300, 301)).toEqual([false, true]);
  expect(answers("(300px < width)", 300, 301)).toEqual([false, true]);
  expect(answers("(20rem <= width < 48.5rem)", 319, 320, 775, 776)).toEqual([false, true, true, false]);
  expect(answers("(1000px >= inline-size > .5rem)", 1000, 1001, 8)).toEqual([true, false, false]);
  expect(answers("not (width >= 28rem)", 447, 448)).toEqual([true, false]);
  expect(answers("(min-width: 100px) and (max-width: 200px)", 99, 150, 201)).toEqual([false, true, false]);
  expect(answers("(width < 100px) or (width > 200px)", 99, 150, 201)).toEqual([true, false, true]);
  expect(answers("((width < 100px) or (not (width <= 200px))) and (width != 0)", 1)).toBeNull();
  expect(answers("((width < 100px) or (not (width <= 200px))) and (width > 0)", 99, 150, 201)).toEqual([true, false, true]);
  expect(answers("(width)", 0, 1)).toEqual([false, true]);
});

test("one that isn't: with its height, or not read here", () => {
  for (const condition of ["(height > 10px)", "(orientation: landscape) and (width > 1px)", "(min-aspect-ratio: 16/9)", "(block-size < 1rem)"]) expect(readCondition(condition)).toBe("size");
  for (const condition of ["(width > calc(1rem + 2px))", "(width > 50vw)", "(width > 10)", "style(--a: 1)", "(width > 1px) and style(--height: 1)", "(width > 1px) and (width < 2px) or (width > 3px)", "(width > 1px", "nothing", ""]) {
    expect(readCondition(condition)).toBeNull();
  }
});

// Enough of the CSSOM to put a rule in another's place.
class Rules {
  cssRules: any[] = [];
  insertRule(text: string, index: number) {
    this.cssRules.splice(index, 0, parse(text));
    return index;
  }
  deleteRule(index: number) {
    this.cssRules.splice(index, 1);
  }
}
/** `kept`: what the browser can't write again. */
const parse = (text: string): any => {
  const open = text.indexOf("{");
  const head = text.slice(0, open).trim();
  const body = text.slice(open + 1, text.lastIndexOf("}")).trim();
  const rule: any = new Rules();
  if (head.startsWith("@container")) {
    const [, name, query] = /^@container\s+(?:(?!not\b|style\()([\w-]+)\s+)?(.*)$/.exec(head)!;
    Object.assign(rule, { containerName: name ?? "", containerQuery: query });
  } else Object.assign(rule, { selectorText: head, style: { cssText: body } });
  if (rule.containerQuery !== undefined || body.includes("{")) for (let i = 0; i < body.length; ) {
    let depth = 0, end = body.indexOf("{", i);
    do depth += { "{": 1, "}": -1 }[body[end]!] ?? 0; while (end++ < body.length && depth);
    rule.cssRules.push(parse(body.slice(i, end).trim()));
    while (/\s/.test(body[end] ?? "")) end++;
    i = end;
  }
  Object.defineProperty(rule, "cssText", { get: () => `${head} { ${rule.cssRules.length ? rule.cssRules.map((r: any) => r.cssText).join(" ") : body} }` });
  return rule;
};
const sheet = (...rules: string[]) => Object.assign(new Rules(), { cssRules: rules.map(parse) });
const written = (s: Rules) => s.cssRules.map((r) => r.cssText.replaceAll(/--sd-cq-\d+/g, "--n"));

test("a rule about a width is put in a pair, in its place and in one rule; the others stay as they are", () => {
  const s = sheet("p { color: red }", "@container side (min-width: 300px) { .a { color: blue } }", "@container (height > 1px) { .b { color: blue } }", "i { color: red }");
  expect(pairRules(s)).toEqual([]);
  expect(written(s)).toEqual([
    "p { color: red }",
    "@media all { @container not ((style(--n: 1)) or (style(--n: 0))) { @container side (min-width: 300px) { .a { color: blue } } } @container style(--n: 1) { .a { color: blue } } }",
    "@container (height > 1px) { .b { color: blue } }",
    "i { color: red }",
  ]);
  // Once: read again, nothing more.
  const before = written(s);
  pairRules(s);
  expect(written(s)).toEqual(before);
});

test("the same condition has one answer, whatever it's for; not by another name", () => {
  const s = sheet("@container (width > 77px) { .a { color: blue } }", "@container (width > 77px) { .b { color: blue } }", "@container side (width > 77px) { .c { color: blue } }");
  pairRules(s);
  const numbers = s.cssRules.map((r) => r.cssRules[1].containerQuery);
  expect(numbers[0]).toBe(numbers[1]);
  expect(numbers[2]).not.toBe(numbers[0]);
});

test("one in another: both", () => {
  const s = sheet("@container (width > 1px) { @container side (width > 2px) { .a { color: blue } } }");
  pairRules(s);
  const inner = "@media all { @container not ((style(--n: 1)) or (style(--n: 0))) { @container side (width > 2px) { .a { color: blue } } } @container style(--n: 1) { .a { color: blue } } }";
  expect(written(s)).toEqual([`@media all { @container not ((style(--n: 1)) or (style(--n: 0))) { @container (width > 1px) { ${inner} } } @container style(--n: 1) { ${inner} } }`]);
});

test("a stylesheet that code writes stays as it is, and the containers it looks at with it", () => {
  const s = sheet("@container side (width > 300px) { .a { color: blue } }");
  const [rule] = s.cssRules;
  expect(pairRules(s, false)).toEqual([{ selector: ".a", name: "side" }]);
  expect(s.cssRules).toEqual([rule]);
});

test("what needs the real width of a container is said", () => {
  expect(pairRules(sheet(".a { width: 100cqw }", ".b { --size: 50cqi }", ".c { height: 10cqh }"))).toEqual([
    { selector: ".b", name: "", below: true },
    { selector: ".a", name: "", below: false },
  ]);
  expect(pairRules(sheet("@container side (width > calc(1px + 1rem)) { .a { color: blue } }"))).toEqual([{ selector: ".a", name: "side" }]);
  // WebKit asks `style()` for it with an earlier style.
  expect(pairRules(sheet("@container side (width > 5px) { .a::before { color: blue } }"))).toEqual([{ selector: ".a::before", name: "side" }]);
});

test("a rule the browser can't write as it read it stays as it is, and its containers with it", () => {
  const s = sheet("@container side (width > 1234px) { .a { color: blue } }");
  const [rule] = s.cssRules;
  s.insertRule = function (text, index) {
    return Rules.prototype.insertRule.call(this, text.replaceAll("color: blue", ""), index);
  };
  expect(pairRules(s)).toEqual([{ selector: ".a", name: "side" }]);
  expect(s.cssRules).toEqual([rule]);
});

test("what a selector can come to match, without an element or a class more", () => {
  const said: Record<string, string> = {
    ".a:hover": ".a",
    ":hover > .a": "*>.a",
    ".a::before": ".a",
    "::before": "*",
    "a[href^='x]'] b": "a[href^='x]'] b",
    ".a:not(.b, :has(.c)) .d": ".a .d",
    ":is(.a:focus, [data-open]) .b": ":is(.a,[data-open]) .b",
    ":is(:focus, .a) .b": ":is(*,.a) .b",
    ":root .a": ":root .a",
    ".x > .a + .b": ".x>.b",
    ".a ~ .b:nth-child(2n + 1 of .c)": ".b",
    ":is(.a + .b, .c) ~ .d, .e": ".d,.e",
    ".\\@md\\:flex:where(.dark, .dark *)": ".\\@md\\:flex:where(.dark,.dark *)",
    ".w-\\[10px\\]": ".w-\\[10px\\]",
    "*": "*",
  };
  for (const [selector, loose] of Object.entries(said)) expect({ selector, loose: loosened(selector) }).toEqual({ selector, loose });
});
