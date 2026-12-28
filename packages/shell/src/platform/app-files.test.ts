// The app's files as a page writes them: through the server, over the events bus.
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

test("the tabs of a user who signs out: gone, whatever a page that has them saves after", async () => {
  server.serveAppFiles();
  const [main, other] = [server.tabsFile(), server.tabsFile("app-2")];
  const files = () => readdirSync(dir).filter((name) => name.startsWith("tabs-"));
  const [before, beside] = [await page.savedTabs(main), await page.savedTabs(other)];
  await Promise.all([before.save("a"), beside.save("b")]);
  await before.save("c");
  writeFileSync(join(dir, `${main}.1.x.tmp`), "a write cut short");
  writeFileSync(join(dir, "kitop-store.json"), "{}");
  expect(files()).toContain(`${main}.bak`);
  await server.forgetTabs();
  expect(files()).toEqual([]);
  expect(read("kitop-store.json")).toBe("{}");
  await Promise.all([before.save("still"), beside.save("there")]);
  expect(files()).toEqual([]);
  // The next one's: read after, saved.
  const next = await page.savedTabs(main);
  expect(next.text).toBeNull();
  await next.save("next");
  await before.save("late");
  expect(read(main)).toBe("next");
  // One window's tabs, that are another user's: those of the others stay.
  await (await page.savedTabs(other)).save("others");
  const theirs = await page.savedTabs(main);
  expect(theirs.text).toBe("next");
  await theirs.forget();
  expect(files()).toEqual([other]);
  await next.save("from the page before");
  expect(files()).toEqual([other]);
  await theirs.save("mine");
  expect([read(main), read(other)]).toEqual(["mine", "others"]);
});

test("a read that crosses a forget doesn't bring the tabs back", async () => {
  server.serveAppFiles();
  const main = server.tabsFile();
  await (await page.savedTabs(main)).save("hers");
  const [read_] = await Promise.all([page.savedTabs(main), server.forgetTabs()]);
  await read_.save(read_.text ?? "nothing");
  expect(readdirSync(dir).includes(main) && read(main) === "hers").toBe(false);
});

test("another user's tabs forgotten, and asked for again while the server is slow: what's saved next is kept", async () => {
  server.serveAppFiles();
  const main = server.tabsFile();
  await (await page.savedTabs(main)).save("hers");
  const his = await page.savedTabs(main);
  deliver = (m) => {
    if (m.channel !== "appfile:reply") return true;
    setTimeout(() => deliverPlatformEvent("message", m), 700); // the page asks again after 500
    return false;
  };
  await his.forget();
  expect(sent.filter((m) => m.data.op === "forget").length).toBeGreaterThan(1);
  deliver = () => true;
  await his.save("his");
  expect(read(main)).toBe("his");
});

test("signed out while a page forgets another user's tabs: it doesn't save either", async () => {
  server.serveAppFiles();
  const his = await page.savedTabs(server.tabsFile());
  await server.forgetTabs();
  await his.forget();
  await his.save("his");
  expect(readdirSync(dir)).not.toContain(server.tabsFile());
});

test("a page forgets tabs, and nothing else", async () => {
  server.serveAppFiles();
  writeFileSync(join(dir, "kitop-store.json"), "{}");
  const ask = async (name: string) => {
    const nonce = `n-${name}`;
    deliverPlatformEvent("message", { channel: "appfile:request", data: { op: "forget", dir: "userData", name, nonce } });
    while (!sent.some((m) => m.channel === "appfile:reply" && m.data.nonce === nonce)) await Bun.sleep(1);
    return sent.find((m) => m.channel === "appfile:reply" && m.data.nonce === nonce)!.data;
  };
  expect((await ask("kitop-store.json")).error).toContain("not one a page can forget");
  expect((await ask("tabs-app.json")).ok).toBe(true);
  expect(read("kitop-store.json")).toBe("{}");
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
