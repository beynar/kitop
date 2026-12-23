// Which rules look at the width of a pane, and at which widths: what lets a page's container keep its
// width while the line between two panes is dragged. (In a page: examples/panes/tests/retain.test.ts.)
import { expect, test } from "bun:test";
import { containerRules, crosses, lengthsIn } from "./pane-queries.ts";

const style = (selectorText: string, cssText = "", cssRules: unknown[] = []) => ({ selectorText, style: { cssText }, cssRules });
const container = (containerQuery: string, cssRules: unknown[], containerName = "") => ({ containerQuery, containerName, cssRules });
const read = (...cssRules: unknown[]) => containerRules([{ cssRules } as never]);

test("the lengths of a condition; null when it can't be told from them", () => {
  const px = (value: number) => ({ value, unit: "px" });
  expect(lengthsIn("(max-width: 600px)")).toEqual([px(600)]);
  expect(lengthsIn("(20rem <= width < 48.5rem) and (not (width = .5em))")).toEqual([
    { value: 20, unit: "rem" },
    { value: 48.5, unit: "rem" },
    { value: 0.5, unit: "em" },
  ]);
  expect(lengthsIn("(orientation: portrait) or (min-aspect-ratio: 16/9)")).toEqual([]);
  expect(lengthsIn("style(--pane-2: 3)")).toEqual([]);
  expect(lengthsIn("(width > calc(10rem + 2px))")).toBeNull();
  expect(lengthsIn("(width > 50vw)")).toBeNull();
});

test("the rules of a container, wherever they're written", () => {
  const at = (value: number) => [{ value, unit: "px" }];
  expect(read(style("p", "color: red"), { cssRules: [container("(width > 1px)", [style("a"), style("b")], "side")] })).toEqual([
    { selector: "a", name: "side", lengths: at(1) },
    { selector: "b", name: "side", lengths: at(1) },
  ]);
  // One in the other: both count.
  expect(read(container("(width > 1px)", [container("(width > 2px)", [style("a")])]))?.map((r) => r.lengths)).toEqual([at(1), at(2)]);
  // Nested in a style rule: for what that rule is for.
  const declarations = { style: { cssText: "color: red" } };
  expect(read(style(".a, .b", "", [container("(width > 1px)", [declarations, style("&:hover"), style("i")])]))?.map((r) => r.selector)).toEqual([
    ".a, .b",
    ":is(.a, .b):hover",
    ":is(.a, .b) :is(i)",
  ]);
  // What `@scope` limits isn't in the selector.
  expect(read({ start: ".card", cssRules: [container("(width > 1px)", [style(":scope")])] })?.[0]!.selector).toBe("*");
});

test("the units of a container: every width counts", () => {
  expect(read(style("a", "width: 100cqw"), style("b", "height: 10cqh"), style("c", "width: 1cqmin"))).toEqual([
    { selector: "a", name: "", lengths: null },
    { selector: "c", name: "", lengths: null },
  ]);
  // Inherited, or animated: anything can use it.
  expect(read(style(":root", "color: red; --wide: calc(100cqi - 2px)"))?.[0]!.selector).toBe("*");
  expect(read({ name: "grow", cssRules: [{ keyText: "to", style: { cssText: "width: 50cqw" } }] })?.[0]!.selector).toBe("*");
});

test("a stylesheet that can't be read: nothing is known", () => {
  const refused = { get cssRules(): never { throw new Error("SecurityError"); } };
  expect(containerRules([refused])).toBeNull();
  expect(containerRules([{ ...{ cssRules: [] }, disabled: true }])).toEqual([]);
  expect(read({ styleSheet: { cssRules: [container("(width > 1px)", [style("a")])] } })).toHaveLength(1);
});

test("a width crossed, or reached", () => {
  expect(crosses(300, 500, [450])).toBe(true);
  expect(crosses(500, 451, [450, 200])).toBe(false);
  expect(crosses(451, 450, [450])).toBe(true); // `<=`
  expect(crosses(450, 449, [450])).toBe(true); // `<`
  expect(crosses(449, 440, [450])).toBe(false);
  expect(crosses(300, 500, [])).toBe(false);
});
