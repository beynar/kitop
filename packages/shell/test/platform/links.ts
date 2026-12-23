// Links the app is opened with (`openUrls`), as the system hands them over: to the server code at once, and to
// the main window's page, kept until a listener there heard them. The harness page listens unless told not to
// (sessionStorage.deaf). macOS and Linux; on Windows, examples/notes/tests/links.test.ts.
import { mkdirSync } from "node:fs";
import { connect } from "node:net";
import type { Harness } from "../harness-worker.ts";

export default async (t: Harness) => {
  const linux = process.platform === "linux";
  const main = 0;
  const caches = (await t.call("app", "getPath", { name: "caches" })).value;
  if (linux) {
    // An app that has just quit, or is starting: it has the lock and answers nobody.
    mkdirSync(caches, { recursive: true });
    const holder = Bun.spawn(["flock", `${caches}/instance.lock`, "sleep", "0.8"]);
    await t.sleep(200);
    const lock = await t.call("app", "requestSingleInstanceLock");
    t.check("the single-instance lock waits for one that is on its way out", lock.value?.acquired === true, lock);
    await holder.exited;
  }

  /** What the system does: an Apple event on macOS, a second instance on Linux. */
  const open = async (...urls: string[]) => {
    if (!linux) return void (await t.call("webview", "_test", { action: "openFiles", urls }));
    await new Promise<void>((resolve, reject) => {
      const socket = connect(`${caches}/instance.sock`, () => socket.end(JSON.stringify({ argv: ["app", ...urls], cwd: "/tmp" }), resolve));
      socket.on("error", reject);
    });
  };
  const js = async (windowId: number, code: string) => (await t.call("webview", "executeJavaScript", { windowId, code })).value;
  /** What a page's `openUrls` said since its document is there. null: no page. */
  const got = async (windowId = main): Promise<string[] | null> => (await js(windowId, "window.links ? JSON.parse(JSON.stringify(links)) : null")) ?? null;
  const told = () => (t.events.get("openUrls") ?? []).flatMap((e) => e.urls as string[]);
  const until = async (what: () => Promise<unknown> | unknown, ms = 4000) => {
    for (const end = Date.now() + ms; Date.now() < end; await t.sleep(30)) if (await what()) return true;
    return false;
  };
  const has = (url: string, windowId = main) => until(async () => (await got(windowId))?.includes(url));
  const go = (path: string, windowId = main) => js(windowId, `setTimeout(() => { location.href = ${JSON.stringify(path)}; }, 0); 1`);
  /** Another document is there. */
  const fresh = async (act: () => Promise<unknown>, windowId = main) => {
    await js(windowId, "window.old = true; 1");
    await act();
    return until(async () => (await js(windowId, "!window.old && !!window.links")) === true);
  };
  const visible = async () => (await t.call("window", "isVisible", { windowId: main })).value === true;

  // -- the link that starts the app (HARNESS_WINDOW in run-platform-linux.sh)
  const cold = linux ? ["harness-test://cold?q=caf\u00e9"] : [];
  if (linux) {
    t.check("the link that starts the app: the page, once it's there", await has(cold[0]!), await got());
    t.check("…the server code", told().join() === cold.join(), told());
    await fresh(() => t.call("webview", "reload"));
    t.events.delete("openUrls");
  }

  // -- one page, one time
  await open("harness-test://one", "harness-test://two?a=b&c=%20d#é");
  t.check("a link, its page", await has("harness-test://one"), await got());
  t.check("the server code gets it too, as it was", told().join() === (await got())!.join() && told().length === 2, told());
  t.check("without what is between the page and the native side", !("seq" in (t.events.get("openUrls")?.[0] ?? { seq: 1 })), t.events.get("openUrls"));
  const initial = (await t.call("deepLink", "getInitialUrls")).value;
  t.check("getInitialUrls: what started the app, not what came later", initial?.join() === cold.join(), initial);
  await fresh(() => t.call("webview", "reload"));
  await t.sleep(300);
  t.check("heard: the page after a reload doesn't get it again", (await got())?.length === 0, await got());

  // -- nobody listens in this page: the next one gets it
  await fresh(async () => (await js(main, "sessionStorage.deaf = 1; 1"), await t.call("webview", "reload")));
  await open("harness-test://unheard");
  await has("harness-test://unheard");
  await fresh(() => t.call("webview", "reload"));
  t.check("not heard: the page after a reload gets it", await has("harness-test://unheard"), await got());
  await fresh(async () => (await js(main, "delete sessionStorage.deaf; 1"), await go("/elsewhere")));
  t.check("…and the one after it, on another path", await has("harness-test://unheard"), await got());
  await fresh(() => t.call("webview", "reload"));
  await t.sleep(300);
  t.check("…until it's heard", (await got())?.length === 0, await got());
  t.check("the server code got it once", told().filter((url) => url === "harness-test://unheard").length === 1, told());

  // -- a link while the page changes
  await fresh(async () => {
    await go("/later?ms=700");
    await t.sleep(250);
    await open("harness-test://between");
    await t.sleep(100);
    t.check("a page is on its way: the one that leaves isn't given the link", !(await got())?.includes("harness-test://between"), await got());
  });
  t.check("…the one that comes is", await has("harness-test://between"), await got());
  await go("/nothing?ms=700"); // 204: no document comes
  await t.sleep(250);
  await open("harness-test://stays");
  t.check("the page stays after all: it gets it", await has("harness-test://stays"), await got());
  await go("#section");
  await open("harness-test://hash");
  t.check("a link right after a #fragment", await has("harness-test://hash"), await got());
  await js(main, "history.pushState({}, '', '/pushed'); 1");
  await open("harness-test://pushed");
  t.check("a link right after pushState", await has("harness-test://pushed"), await got());

  // -- Universal Links, and a window that was minimized
  if (!linux) {
    const universal = (await t.call("webview", "_test", { action: "universalLink", url: "https://app.example.com/notes/1?a=b#c" })).value;
    t.check("a Universal Link", universal?.will === true && universal.continued === true && await has("https://app.example.com/notes/1?a=b#c"), { universal, got: await got() });
    const handoff = (await t.call("webview", "_test", { action: "universalLink", type: "com.example.handoff" })).value;
    t.check("another activity isn't taken", handoff?.will === false && handoff.continued === false, handoff);
  }
  await t.call("window", "minimize", { windowId: main });
  await until(async () => (await t.call("window", "isMinimized", { windowId: main })).value?.minimized === true);
  await open("harness-test://minimized");
  t.check("a link brings a minimized window back", await until(async () => (await t.call("window", "isMinimized", { windowId: main })).value?.minimized === false) && await has("harness-test://minimized"), await got());

  // -- several windows: the main one's page
  const second = (await t.call("window", "create", { label: "links-second", width: 300, height: 200, path: "/?second" })).value?.windowId as number;
  await until(async () => (await got(second)) !== null);
  await open("harness-test://main-only");
  t.check("several windows: the main one", await has("harness-test://main-only"), await got());
  await t.sleep(200);
  t.check("…and only it", (await got(second))?.length === 0, await got(second));

  // -- the end of a sign-in that the second window started
  const state = "kJ3x_state-0123456789abcdef";
  await js(second, `__shell.expect(${JSON.stringify(state)}, true); 1`);
  await t.call("window", "hide", { windowId: main });
  await until(async () => !(await visible()));
  await open(`harness-test://callback?code=secret&state=${state}`);
  t.check("a sign-in's link: the window that started it", await until(async () => (await got(second))?.some((url) => url.includes(state))), await got(second));
  await t.sleep(300);
  t.check("…no other window, not the server code, and the main window stays hidden", !(await got())?.some((url) => url.includes(state)) && !told().some((url) => url.includes(state)) && !(await visible()), { page: await got(), told: told() });
  await js(second, `__shell.expect(${JSON.stringify(state)}, false); 1`);
  await open(`harness-test://callback?again&state=${state}`);
  t.check("it's over: a link like any other", await until(async () => (await got())?.some((url) => url.includes("again"))), await got());
  t.check("a link brings a hidden window back", await until(visible));
  await js(second, "__shell.expect('short', true); 1");
  await open("harness-test://a-short-one");
  t.check("a mark too short to be one is ignored", await has("harness-test://a-short-one"), await got());

  // -- the main window goes: the next one is the main one
  await js(main, "sessionStorage.deaf = 1; 1");
  await open("harness-test://inherited");
  await has("harness-test://inherited");
  await t.call("window", "close", { windowId: main });
  t.check("its page never heard a link: the next window's gets it", await has("harness-test://inherited", main), await got(main));
};
