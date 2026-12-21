// The same navigation IDs and callbacks WebView2 supplies, including out-of-order completions.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const cxx = Bun.which("c++") ?? Bun.which("clang++") ?? Bun.which("g++");

test.skipIf(!cxx)("WebView2 tracks the requested document through setup, redirects, replacement and cancellation", () => {
  const dir = mkdtempSync(join(tmpdir(), "kitop-navigation-"));
  try {
    const source = join(dir, "test.cc");
    const exe = join(dir, process.platform === "win32" ? "test.exe" : "test");
    writeFileSync(source, `
#include "navigation.hpp"
#include <cassert>
int main() {
  sd::win::DocumentLoad load;
  assert(!load.loading() && !load.awaitingDocument());
  auto a = load.queue();
  assert(load.loading() && !load.awaitingDocument()); // no controller yet
  auto b = load.queue();
  assert(!load.dispatch(a)); // late session callback
  assert(load.dispatch(b) && load.loading() && !load.awaitingDocument()); // controller ready, no response
  assert(load.start(11, false) && load.loading() && load.awaitingDocument());
  assert(load.start(11, true) && load.loading() && load.awaitingDocument()); // same ID on redirect
  assert(load.start(12, false) && load.awaitingDocument()); // the page starts another navigation
  assert(!load.commit(11) && load.awaitingDocument()); // stale ContentLoading ignored
  assert(!load.finish(11) && load.loading() && load.awaitingDocument());
  assert(!load.start(11, true) && load.loading() && load.awaitingDocument());
  assert(load.commit(12) && load.loading() && !load.awaitingDocument()); // subframes after commit don't get the top header
  assert(load.finish(12) && !load.loading() && !load.awaitingDocument());
  assert(!load.finish(12));

  assert(load.start(13, false) && load.awaitingDocument());
  auto c = load.queue();
  assert(!load.finish(13) && load.loading() && !load.awaitingDocument()); // canceled before the new NavigationStarting
  assert(load.dispatch(c));
  assert(load.start(14, false) && load.awaitingDocument());
  load.sameDocument();
  assert(load.loading() && load.awaitingDocument()); // a history update cannot finish a full load
  assert(load.finish(14) && !load.loading() && !load.awaitingDocument()); // also on navigation failure
  auto d = load.queue();
  load.cancel();
  assert(!load.dispatch(d) && !load.loading() && !load.awaitingDocument());
  assert(load.dispatch(load.queue()));
  load.sameDocument(); // a fragment has no NavigationStarting
  assert(!load.loading() && !load.awaitingDocument());
}
`);
    const include = resolve(import.meta.dir, "../native/windows");
    const built = Bun.spawnSync([cxx!, "-std=c++17", `-I${include}`, source, "-o", exe], { stderr: "pipe" });
    if (built.exitCode) throw new Error(built.stderr.toString());
    const run = Bun.spawnSync([exe], { stderr: "pipe" });
    if (run.stderr.length) throw new Error(run.stderr.toString());
    expect(run.exitCode).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
