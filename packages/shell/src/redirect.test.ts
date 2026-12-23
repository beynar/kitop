// The link that ends a sign-in: the native side gives it to the page that waits, which must see it as its own.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { signInAnswer } from "./platform/oauth";

const cxx = Bun.which("c++") ?? Bun.which("clang++") ?? Bun.which("g++");

// url, redirect, state: a line each, on stdin.
const PROGRAM = `
#include <iostream>
#include "redirect.hpp"
int main() {
  std::string url, redirect, state;
  while (std::getline(std::cin, url) && std::getline(std::cin, redirect) && std::getline(std::cin, state))
    std::cout << sd::redirect::ends_sign_in(url, redirect, state);
}
`;

const state = "q5s_Zk-1dX0aXyWc7rJf3w";
const cases: [url: string, redirect: string, state: string, its: boolean][] = [
  [`app:/oauth/callback?code=1&state=${state}`, "app:/oauth/callback", state, true],
  [`APP:/oauth/callback?state=${state}&code=1#x`, "app:/oauth/callback", state, true],
  [`app:///oauth/callback?state=${state}`, "app:/oauth/callback", state, true],
  [`app://oauth/callback?state=${state}`, "app://oauth/callback", state, true],
  [`app:/cb?error=access_denied&error_description=a+b&state=${state}`, "app:/cb", state, true],
  [`app:/cb?st%61te=${state}`, "app:/cb", state, true],
  [`app:/caf%C3%A9?state=${state}`, "app:/caf%C3%A9", state, true],
  ["app:/cb?state=a%20b%2Bc", "app:/cb", "a b+c", true],
  ["app:/cb?state=a+b", "app:/cb", "a b", true],
  // Two answers in one, or another way to write the redirect: not what was asked for.
  [`app:/cb?state=other&state=${state}`, "app:/cb", state, false],
  [`app:/cb?state=${state}&state=other`, "app:/cb", state, false],
  [`app:/cb?state=${state}&state=${state}`, "app:/cb", state, false],
  [`app:/x/../cb?state=${state}`, "app:/cb", state, false],
  [`app:/café?state=${state}`, "app:/caf%C3%A9", state, false],
  // One `?` starts the query, the next is in the first name.
  [`app:/cb??state=${state}&code=1`, "app:/cb", state, false],
  [`app:/cb??state=other&state=${state}`, "app:/cb", state, true],
  [`app:/cb?&state=${state}`, "app:/cb", state, true],
  // Another link of the app that has the state somewhere in it, or another sign-in's.
  [`app:/note?back=${state}`, "app:/cb", state, false],
  [`app:/cb/more?state=${state}`, "app:/cb", state, false],
  [`app:/cb/?state=${state}`, "app:/cb", state, false],
  [`app://cb?state=${state}`, "app:/cb", state, false],
  [`other:/cb?state=${state}`, "app:/cb", state, false],
  [`app:/cb?state=${state}x`, "app:/cb", state, false],
  [`app:/cb?states=${state}`, "app:/cb", state, false],
  [`app:/cb#state=${state}`, "app:/cb", state, false],
  [`app:/cb?x=1#?state=${state}`, "app:/cb", state, false],
  ["app:/cb?state=", "app:/cb", state, false],
  ["app:/cb", "app:/cb", state, false],
  ["--flag", "app:/cb", state, false],
  ["/a/file?state=x", "app:/cb", "x", false],
];

test("the page and the native side agree on the link that ends a sign-in", () => {
  expect(cases.map(([url, redirect, state]) => signInAnswer(url, redirect, state) !== null)).toEqual(cases.map(([, , , its]) => its));
});

test.skipIf(!cxx)("…natively", () => {
  const dir = mkdtempSync(join(tmpdir(), "kitop-redirect-"));
  try {
    writeFileSync(join(dir, "main.cc"), PROGRAM);
    const exe = join(dir, process.platform === "win32" ? "main.exe" : "main");
    const built = Bun.spawnSync([cxx!, "-std=c++17", `-I${resolve(import.meta.dir, "../native/portable")}`, join(dir, "main.cc"), "-o", exe], { stderr: "pipe" });
    if (built.exitCode !== 0) throw new Error(built.stderr.toString());
    const ran = Bun.spawnSync([exe], { stdin: new TextEncoder().encode(cases.map((c) => c.slice(0, 3).join("\n")).join("\n") + "\n") });
    expect([...ran.stdout.toString()].map(Number)).toEqual(cases.map(([, , , its]) => Number(its)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
