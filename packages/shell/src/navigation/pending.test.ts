import { expect, test } from "bun:test";
import type { Component } from "svelte";
import type { SkeletonProps } from "../navigation.ts";
import { Pending, samePage, ViewSkeletons, type Loader } from "./pending.svelte.ts";

const target = (slug: string) => ({ route: { id: "/(app)/[slug]" }, params: { slug }, url: new URL(`https://app.test/${slug}`) });
const module = { default: (() => ({})) as Component<SkeletonProps> };
const setup = (load: Loader = async () => module) => ({
  loaders: new Map([[target("a").route.id, load]]),
  resolve: async (url: URL) => target(url.pathname.slice(1)),
  delay: 0,
  minDuration: 0,
});
test("a page to itself: the same route with the same params, whatever the query", () => {
  const at = (id: string | null, params: Record<string, unknown> | null = {}) => ({ route: { id }, params });
  expect(samePage(at("/reports"), at("/reports"))).toBe(true);
  expect(samePage(at("/p/[id]", { id: "42" }), at("/p/[id]", { id: "42" }))).toBe(true);
  expect(samePage(at("/p/[id]", { id: "42" }), at("/p/[id]", { id: "43" }))).toBe(false);
  expect(samePage(at("/reports/[[period]]"), at("/reports/[[period]]", { period: "month" }))).toBe(false);
  expect(samePage(at("/reports/[[period]]", { period: "month" }), at("/reports/[[period]]"))).toBe(false);
  expect(samePage(at("/reports"), at("/board"))).toBe(false);
  // The first page, a route SvelteKit doesn't have, a document that unloads.
  expect(samePage(null, at("/reports"))).toBe(false);
  expect(samePage(at(null, null), at(null, null))).toBe(false);
  expect(samePage(at("/reports"), null)).toBe(false);
});

const tick = async () => {
  await Promise.resolve();
  await Bun.sleep(5);
};

test("a fast page doesn't flash or wait for the import or minDuration", async () => {
  const page = new Pending({ ...setup(), delay: 30, minDuration: 1000 });
  page.start(target("fast"));
  await Promise.resolve();
  expect(page.visible).toBeNull();
  expect(page.finish()).toBeUndefined();
  await Bun.sleep(40);
  expect(page.visible).toBeNull();

  const slow = Promise.withResolvers<typeof module>();
  const other = new Pending(setup(() => slow.promise));
  other.start(target("late"));
  expect(other.finish()).toBeUndefined();
  slow.resolve(module);
  await tick();
  expect(other.visible).toBeNull();
});

test("superseded imports cannot replace the next destination, and a missing skeleton clears it", async () => {
  const slow = Promise.withResolvers<typeof module>();
  let first = true;
  const page = new Pending(setup(async () => first ? slow.promise : module));
  page.start(target("late"));
  first = false;
  page.start(target("next"));
  await tick();
  expect(page.visible?.props.params.slug).toBe("next");
  slow.resolve(module);
  await tick();
  expect(page.visible?.props.params.slug).toBe("next");
  page.start({ ...target("plain"), route: { id: "/plain" } });
  await tick();
  expect(page.visible).toBeNull();
});

test("the minimum starts when shown and is interrupted immediately when superseded", async () => {
  const page = new Pending({ ...setup(), minDuration: 80 });
  const start = performance.now();
  page.start(target("a"));
  await tick();
  expect(page.visible).not.toBeNull();
  await page.finish();
  expect(performance.now() - start).toBeGreaterThanOrEqual(75);
  expect(page.visible).toBeNull();

  const pending = new Pending({ ...setup(), minDuration: 60_000 });
  pending.start(target("b"));
  await tick();
  const waiting = pending.finish();
  expect(waiting).toBeInstanceOf(Promise);
  pending.start(target("c"));
  await waiting;
  await tick();
  expect(pending.visible?.props.params.slug).toBe("c");
  pending.cancel();
});

test("views match URLs independently and stay covered until the platform shows them", async () => {
  const stalled = Promise.withResolvers<SkeletonProps>();
  const views = new ViewSkeletons({
    ...setup(),
    resolve: async (url) => url.pathname === "/late" ? stalled.promise : target(url.pathname.slice(1)),
  });
  const a = views.create("one");
  const b = views.create("two");
  a.start(target("late").url);
  b.start(target("b").url);
  a.start(target("a").url);
  stalled.resolve(target("late"));
  await tick();
  expect(a.visible?.props.params.slug).toBe("a");
  await b.finish(true);
  expect(b.visible?.props.params.slug).toBe("b");
  b.cancel();
  expect(b.visible).toBeNull();
  expect(a.visible?.props.params.slug).toBe("a");
  a.cancel();
});
