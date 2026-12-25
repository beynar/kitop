// The app's files as a page writes them: through the server, over the events bus.
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as AppFiles from "./app-files.ts";
import { deliverPlatformEvent, initPlatformForTests } from "./bus.ts";

// The module as the server has it, then as a page does: it looks once whether it's in one. Each its own
// here: it remembers the app's folder, that other tests name too.
const server = (await import("./app-files.ts?server" as string)) as typeof AppFiles;
const g = globalThis as Record<string, unknown>;
const was = { window: g.window, document: g.document, addEventListener: g.addEventListener, removeEventListener: g.removeEventListener };
const events = new EventTarget();
Object.assign(g, { window: g.window ?? {}, document: g.document ?? {}, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
const page = (await import("./app-files.ts?page" as string)) as typeof AppFiles;
afterAll(() => {
  for (const [key, value] of Object.entries(was)) value === undefined ? delete g[key] : (g[key] = value);
});

type Message = { channel: string; data: any };
const dir = mkdtempSync(join(tmpdir(), "kitop-app-files-"));
let sent: Message[] = [];
let deliver: (m: Message) => boolean = () => true;
let replied = 0;
let quitToken = "";
beforeEach(() => {
  sent = [];
  deliver = () => true;
  initPlatformForTests({
    platformCall(request) {
      const { service, op, args } = JSON.parse(request);
      if (op === "emit") {
        sent.push(args);
        if (deliver(args)) queueMicrotask(() => deliverPlatformEvent("message", args));
      }
      if (op === "subscribeQuit") quitToken = args.token;
      if (op === "replyQuit") replied++;
      return JSON.stringify({ ok: true, value: service === "app" && op === "getPath" ? dir : null });
    },
  });
});
const requests = () => sent.filter((m) => m.channel === "appfile:request").map((m) => m.data.text);
const read = (name: string) => readFileSync(join(dir, name), "utf8");

test("a write takes the place of the one before, that nobody answered yet", async () => {
  deliver = () => false; // the server is still connecting
  const a = page.writeAppFile("userData", "tabs-app.json", "A");
  await Bun.sleep(550);
  const b = page.writeAppFile("userData", "tabs-app.json", "B");
  await Bun.sleep(1100);
  expect(requests()).toEqual(["A", "A", "B", "B", "B"]);
  const { nonce } = sent.at(-1)!.data;
  deliverPlatformEvent("message", { channel: "appfile:reply", data: { nonce, ok: true, text: null } });
  await Promise.all([a, b]);
  await Bun.sleep(550);
  expect(requests().length).toBe(5);
});

test("before a quit, the pages that save write what still waits; no other is waited for", async () => {
  // The 300 ms it gives them last 2 s here: a busy machine isn't taken for a page that doesn't answer.
  const { setTimeout } = globalThis;
  using _ = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => setTimeout(fn, ms === 300 ? 2000 : ms)) as typeof setTimeout);
  server.serveAppFiles();
  await Bun.sleep(20);
  const quit = async (reason: string) => {
    const [from, before] = [performance.now(), replied];
    deliverPlatformEvent("beforeQuit", { requestId: 1, reason, deadline: Date.now() + 5000, tokens: [quitToken] });
    while (replied === before) await Bun.sleep(1);
    return performance.now() - from;
  };
  const other = server.tabsFile("app-2");
  const flushed: string[] = [];
  const saves = (name: string, text: string) => page.onSaveBeforeQuit(name, () => (flushed.push(name), page.writeAppFile("userData", name, text)));
  const offMain = saves("tabs-app.json", "main");
  const offOther = saves(other, "other");
  await Bun.sleep(5);
  expect(await quit("menu")).toBeLessThan(1500);
  expect([read("tabs-app.json"), read(other)]).toEqual(["main", "other"]);
  // One is gone: nothing to wait for.
  offOther();
  await Bun.sleep(5);
  flushed.length = 0;
  expect(await quit("menu")).toBeLessThan(1500);
  expect(flushed).toEqual(["tabs-app.json"]);
  // Its page goes, by itself, and comes back.
  events.dispatchEvent(new Event("pagehide"));
  await Bun.sleep(5);
  expect(await quit("menu")).toBeLessThan(1500);
  events.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  await Bun.sleep(5);
  // One that doesn't answer: not for ever.
  deliver = (m) => m.channel !== "appfile:flushed";
  const waited = await quit("menu");
  expect(waited).toBeGreaterThan(1900);
  // The last window closed: the main one's tabs come back, those of another don't.
  deliver = () => true;
  const offLate = saves(other, "late");
  await Bun.sleep(5);
  deliver = (m) => m.channel !== "appfile:flushed" || m.data.name !== other;
  flushed.length = 0;
  expect(await quit("lastWindowClosed")).toBeLessThan(1500);
  expect(flushed).toEqual(["tabs-app.json"]);
  // What it saves by itself afterwards isn't kept either.
  await Promise.all([page.writeAppFile("userData", other, "later"), page.writeAppFile("userData", "tabs-app.json", "later")]);
  expect([read("tabs-app.json"), read(other)]).toEqual(["later", "other"]);
  offMain();
  offLate();
});
