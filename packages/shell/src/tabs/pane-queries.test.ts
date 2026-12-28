// Which rules look at the width of a pane, and at which widths: what lets a page's container keep its
// width while the line between two panes is dragged. (In a page: examples/panes/tests/retain.test.ts.)
import { afterEach, describe, expect, test } from "bun:test";
import { containerRules, crosses, lengthsIn, watchWidths, widthsSeen } from "./pane-queries.ts";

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

// What it asks of a page, without one: `found` is what each selector finds in it.
describe("the widths a page sees", () => {
  type Sheet = { cssRules: unknown[]; disabled?: boolean };
  const globals = ["document", "getComputedStyle", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame"];
  afterEach(() => globals.forEach((name) => delete (globalThis as any)[name]));

  function browser(...sheets: Sheet[]) {
    const document = { styleSheets: sheets, documentElement: {} };
    const observed = new Set<unknown>();
    let mutated: (records: unknown[]) => void = () => {};
    let next: (() => void) | undefined;
    Object.assign(globalThis, {
      document,
      getComputedStyle: () => ({ fontSize: "16px" }),
      MutationObserver: class {
        constructor(callback: typeof mutated) { mutated = callback; }
        observe(node: unknown) { observed.add(node); }
        disconnect() { observed.clear(); }
      },
      requestAnimationFrame: (callback: () => void) => ((next = callback), 1),
      cancelAnimationFrame: () => (next = undefined),
    });
    return {
      observed,
      added: () => mutated([{ type: "childList", addedNodes: [{ nodeType: 1 }] }]),
      styled: (style: string) => mutated([{ type: "attributes", target: { getAttribute: () => style }, addedNodes: [] }]),
      /** The next frame; false when nothing waits for it. */
      frame: () => { const run = next; next = undefined; run?.(); return !!run; },
    };
  }
  const page = (found: Record<string, unknown[]> = {}) => {
    let asked = 0;
    return {
      asked: () => asked,
      localName: "div",
      querySelector: (selector: string) => (selector.startsWith("[style") ? found.inline?.[0] : undefined) ?? null,
      querySelectorAll: (selector: string) => (selector === "*" && asked++, found[selector] ?? []),
    };
  };
  const seenIn = (container: unknown) => widthsSeen(container as Element);
  const inPage = (container: unknown) => ({ parentElement: container });

  test("a rule for nothing in the page yet counts: a class set during the drag is all it takes", () => {
    browser({ cssRules: [container("(max-width: 450px)", [style(".armed h1")], "kitop-pane"), container("(width > 20rem)", [style("i")]), container("(width > 9px)", [style("b")], "side")] });
    expect(seenIn(page())).toEqual([450, 320]);
  });

  test("a unit of the container: every width, once something in the page has it", () => {
    browser({ cssRules: [style(".wide", "width: 100cqw")] });
    const found: Record<string, unknown[]> = {};
    const container = page(found);
    expect(seenIn(container)).toEqual([]);
    found[".wide"] = [inPage(container)];
    expect(seenIn(container)).toBeNull();
    expect(seenIn(page({ inline: [{}] }))).toBeNull();
  });

  test("a shadow root: its own stylesheets count too; a custom element that shows none could have any", () => {
    browser({ cssRules: [] });
    const host = (...adoptedStyleSheets: Sheet[]) => ({ localName: "my-card", shadowRoot: { styleSheets: [], adoptedStyleSheets, ...page() } });
    expect(seenIn(page({ "*": [host({ cssRules: [container("(width > 300px)", [style("p")])] })] }))).toEqual([300]);
    expect(seenIn(page({ "*": [host({ cssRules: [style("p", "width: 50cqi")] })] }))).toBeNull();
    const inner = host({ cssRules: [style("p", "width: 50cqi")] });
    const outer = host();
    outer.shadowRoot = { ...outer.shadowRoot, ...page({ "*": [inner] }) };
    expect(seenIn(page({ "*": [outer] }))).toBeNull();
    expect(seenIn(page({ "*": [{ localName: "my-card", shadowRoot: null }] }))).toBeNull();
    expect(seenIn(page({ "*": [{ localName: "p", shadowRoot: null }] }))).toEqual([]);
    // What Svelte puts around a component given a `--color`.
    expect(seenIn(page({ "*": [{ localName: "svelte-css-wrapper", shadowRoot: null }] }))).toEqual([]);
  });

  test("during the drag: looked at again when an element, a unit or a rule comes, and only then", () => {
    const sheet: Sheet = { cssRules: [container("(width > 300px)", [style("p")])] };
    const b = browser(sheet);
    const found: Record<string, unknown[]> = {};
    const [one, two] = [page(found), page()];
    let changes = 0;
    const watch = watchWidths(new Map([["one", one], ["two", two]]) as never, () => changes++);
    expect([watch.seen("one"), watch.seen("two"), one.asked()]).toEqual([[300], [300], 1]);
    // What a page does as it's resized.
    b.styled("width: 12px");
    for (let i = 0; i < 5; i++) b.frame();
    expect([changes, one.asked()]).toEqual([0, 1]);

    sheet.cssRules.push(container("(width > 500px)", [style("p")])); // insertRule(): no mutation says it
    b.frame();
    expect([changes, watch.seen("one")]).toEqual([1, [300, 500]]);
    sheet.cssRules = [...sheet.cssRules.slice(0, 1), container("(width > 600px)", [style("p")])]; // replaceSync()
    b.frame();
    expect([changes, watch.seen("two")]).toEqual([2, [300, 600]]);

    found.inline = [{}];
    b.styled("width: 50cqw");
    b.frame();
    expect([changes, watch.seen("one"), watch.seen("two")]).toEqual([3, null, [300, 600]]);
    found.inline = [];
    b.added();
    b.frame();
    expect([changes, watch.seen("one"), watch.seen("nobody")]).toEqual([4, null, null]); // it stays so until the end
    watch.stop();
    expect([b.frame(), b.observed.size]).toEqual([false, 0]);
  });

  test("a stylesheet that can't be read comes: every width, for each page, and nothing more to look for", () => {
    const b = browser({ cssRules: [] });
    const watch = watchWidths(new Map([["one", page()]]) as never, () => {});
    expect(watch.seen("one")).toEqual([]);
    (document.styleSheets as unknown as unknown[]).push({ get cssRules(): never { throw new Error("SecurityError"); } });
    b.frame();
    expect(watch.seen("one")).toBeNull();
    b.frame();
    expect(b.frame()).toBe(false);
  });

  test("a unit in a rule that's for nothing yet: looked for at each frame", () => {
    const b = browser({ cssRules: [style(".wide:hover", "width: 100cqw")] });
    const found: Record<string, unknown[]> = {};
    const container = page(found);
    const watch = watchWidths(new Map([["one", container]]) as never, () => {});
    b.frame();
    expect(watch.seen("one")).toEqual([]);
    found[".wide:hover"] = [inPage(container)];
    b.frame();
    expect(watch.seen("one")).toBeNull();
  });
});
