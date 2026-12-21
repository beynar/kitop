import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { planRoutes, routesOverlay, writeRoutes } from "./routes-overlay.js";

const root = mkdtempSync(join(tmpdir(), "routes-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function project(files: string[]) {
  const dir = join(root, String(n++));
  for (const file of files) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), "");
  }
  return dir;
}
const seen = (plan: Map<string, string> | null, dir: string) => (plan ? Object.fromEntries([...plan].map(([as, file]) => [as.replaceAll("\\", "/"), file.slice(dir.length + 1).replaceAll("\\", "/")])) : null);

describe("planRoutes", () => {
  test("one root skeleton covers the app, and removing a section override restores the next parent", () => {
    const section = "(app)/inbox/";
    const dir = project(["skeleton.svelte", "+page.svelte", "settings/+page.svelte", section + "[thread]/attachments/+page.svelte"]);
    for (const side of ["desktop", "web"] as const) {
      const collect = () => {
        const skeletons = new Map<string, string>();
        planRoutes(dir, side, [], skeletons);
        return seen(skeletons, dir);
      };
      const route = "/(app)/inbox/[thread]/attachments";
      const defaults = { "/": "skeleton.svelte", "/settings": "skeleton.svelte", [route]: "skeleton.svelte" };
      expect(collect()).toEqual(defaults);
      const parent = join(dir, section, "skeleton.svelte");
      writeFileSync(parent, "");
      expect(collect()).toEqual({ ...defaults, [route]: section + "skeleton.svelte" });
      rmSync(parent);
      expect(collect()).toEqual(defaults);
    }
  });

  test("a project using none of it keeps its own folder", () => {
    const dir = project(["+page.svelte", "a/+page.ts", "a/helper.ts"]);
    expect(planRoutes(dir, "web")).toBeNull();
    expect(planRoutes(dir, "desktop")).toBeNull();
    expect(planRoutes(dir, "desktop", ["/nothing-here/**"])).toBeNull();
  });

  test("the nearest skeleton belongs to the destination's route id, including groups and layout resets", () => {
    const dir = project([
      "skeleton.svelte", "+page.svelte", "settings/+page.svelte", "settings/+page.server.ts",
      "(app)/skeleton.svelte", "(app)/docs/+page.svelte", "(app)/docs/[id]/+page@.svelte",
      "(app)/docs/[id]/skeleton.svelte", "(app)/docs/[id]/edit/+page.svelte", "api/+server.ts",
    ]);
    const skeletons = new Map<string, string>();
    expect(planRoutes(dir, "web", [], skeletons)).toBeNull(); // no symlinks needed
    expect(seen(skeletons, dir)).toEqual({
      "/": "skeleton.svelte", "/settings": "skeleton.svelte", "/(app)/docs": "(app)/skeleton.svelte",
      "/(app)/docs/[id]": "(app)/docs/[id]/skeleton.svelte", "/(app)/docs/[id]/edit": "(app)/docs/[id]/skeleton.svelte",
    });
  });

  test("excluded pages and desktop-only pages never pull their skeletons into the other build", () => {
    const dir = project([
      "+page.svelte", "web/+page.svelte", "web/skeleton.svelte", "web/sub/+page.svelte",
      "native/+page.desktop.svelte", "native/skeleton.svelte", "orphan/skeleton.svelte",
    ]);
    const collect = (side: "desktop" | "web", exclude = ["/web/**"]) => {
      const skeletons = new Map<string, string>();
      planRoutes(dir, side, exclude, skeletons);
      return seen(skeletons, dir);
    };
    expect(collect("web")).toEqual({ "/web": "web/skeleton.svelte", "/web/sub": "web/skeleton.svelte" });
    expect(collect("desktop")).toEqual({ "/native": "native/skeleton.svelte" });
    expect(collect("desktop", ["/web"])).toEqual({ "/web/sub": "web/skeleton.svelte", "/native": "native/skeleton.svelte" });
  });

  test("invalid skeleton timings are reported at config time", () => {
    expect(() => routesOverlay("desktop", {}, { delay: -1 })).toThrow("skeletons.delay");
    expect(() => routesOverlay("web", {}, { minDuration: Infinity })).toThrow("skeletons.minDuration");
    expect(() => routesOverlay("web", {}, { delay: 0 })).not.toThrow();
  });

  test("a variant takes the place of its file on the desktop, and the website doesn't see it", () => {
    const dir = project(["a/+page.svelte", "a/+page.desktop.svelte", "a/+page.server.ts", "a/+page.server.desktop.ts", "a/+page.ts", "a/+layout.svelte", "only/+page.desktop.svelte", "a/+page.test.ts", "a/helper.ts"]);
    expect(seen(planRoutes(dir, "desktop"), dir)).toEqual({
      "a/+page.svelte": "a/+page.desktop.svelte",
      "a/+page.server.ts": "a/+page.server.desktop.ts",
      "a/+page.ts": "a/+page.ts",
      "a/+layout.svelte": "a/+layout.svelte",
      "only/+page.svelte": "only/+page.desktop.svelte",
    });
    expect(seen(planRoutes(dir, "web"), dir)).toEqual({ "a/+page.svelte": "a/+page.svelte", "a/+page.server.ts": "a/+page.server.ts", "a/+page.ts": "a/+page.ts", "a/+layout.svelte": "a/+layout.svelte" });
  });

  test("a component's variant isn't its module's, and a layout reset is the same page", () => {
    const dir = project(["+page.svelte", "+page.ts", "+page.desktop.ts", "b/+page@.svelte", "b/+page.desktop.svelte"]);
    expect(seen(planRoutes(dir, "desktop"), dir)).toEqual({ "+page.svelte": "+page.svelte", "+page.ts": "+page.desktop.ts", "b/+page.svelte": "b/+page.desktop.svelte" });
  });

  test("exclude: a route alone, a whole subtree, and only on the desktop", () => {
    const dir = project(["+page.svelte", "admin/+layout.svelte", "admin/+page.svelte", "admin/users/+page.svelte", "(marketing)/pricing/+page.svelte", "api/+server.ts", "api/v1/+server.ts"]);
    expect(seen(planRoutes(dir, "desktop", ["/admin", "/(marketing)/**", "/api/**"]), dir)).toEqual({ "+page.svelte": "+page.svelte", "admin/+layout.svelte": "admin/+layout.svelte", "admin/users/+page.svelte": "admin/users/+page.svelte" });
    expect(planRoutes(dir, "web", ["/admin", "/(marketing)/**"])).toBeNull();
  });

  test("exclude: a wildcard in a segment, and at any depth", () => {
    const dir = project(["+page.svelte", "a/debug/+page.svelte", "b/c/debug/+page.svelte", "admin-x/+page.svelte", "admin-y/+page.svelte", "keep/+page.svelte"]);
    expect(Object.keys(seen(planRoutes(dir, "desktop", ["**/debug/**", "/admin-*/**"]), dir)!).sort()).toEqual(["+page.svelte", "keep/+page.svelte"]);
  });
});

describe("writeRoutes", () => {
  test("holds exactly these links, and leaves alone what didn't change", () => {
    const dir = project(["x/+page.svelte", "x/+page.desktop.svelte", "y/+page.svelte"]);
    const out = join(dir, "out");
    const link = (as: string, file: string) => [join(as), join(dir, file)] as const;
    writeRoutes(out, new Map([link("x/+page.svelte", "x/+page.svelte"), link("y/+page.svelte", "y/+page.svelte")]));
    expect(readlinkSync(join(out, "x/+page.svelte"))).toBe(join(dir, "x/+page.svelte"));
    const before = lstatSync(join(out, "y/+page.svelte"), { bigint: true }).ino;

    writeRoutes(out, new Map([link("x/+page.svelte", "x/+page.desktop.svelte"), link("y/+page.svelte", "y/+page.svelte")]));
    expect(readlinkSync(join(out, "x/+page.svelte"))).toBe(join(dir, "x/+page.desktop.svelte"));
    expect(lstatSync(join(out, "y/+page.svelte"), { bigint: true }).ino).toBe(before);

    writeRoutes(out, new Map([link("x/+page.svelte", "x/+page.desktop.svelte")]));
    expect(existsSync(join(out, "y"))).toBe(false);
  });
});
