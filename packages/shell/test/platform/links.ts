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

  /** What the system does: an Apple event on macOS, a second instance on Linux, that the app says it took. */
  let unanswered = 0;
  const open = async (...urls: string[]) => {
    if (!linux) return void (await t.call("webview", "_test", { action: "openFiles", urls }));
    const answer = await new Promise<string>((resolve, reject) => {
      let said = "";
      const socket = connect({ path: `${caches}/instance.sock`, allowHalfOpen: true }, () => socket.end(JSON.stringify({ argv: ["app", ...urls], cwd: "/tmp" })));
      socket.on("data", (data) => (said += data));
      socket.on("end", () => resolve(said));
      socket.on("error", reject);
    });
    if (answer !== "ok") unanswered++;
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
  const minimized = async (windowId = main) => (await t.call("window", "isMinimized", { windowId })).value?.minimized === true;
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
  // Its quit guard too. The server code has its own, that keeps the app here whatever this finds.
  const guards = async () => {
    const asked = t.waitEvent("quitRequested", 4000), over = t.waitEvent("quitCancelled", 4000);
    await t.call("app", "quit");
    const request = await asked;
    await t.call("app", "replyQuit", { token: "server", phase: "quitRequested", requestId: request?.requestId, decision: "cancel" });
    await over;
    return ((request?.tokens ?? []) as string[]).sort().join();
  };
  await t.call("app", "subscribeQuit", { token: "server", phase: "quitRequested" });
  await js(main, `__shell.post({ id: "guard", service: "app", op: "subscribeQuit", args: { token: "page", phase: "quitRequested" } }); 1`);
  await js(main, "1");
  await go("/nothing?ms=700"); // 204: no document comes
  await t.sleep(250);
  await open("harness-test://stays");
  t.check("the page stays after all: it gets it", await has("harness-test://stays"), await got());
  let asked = await guards();
  t.check("…and is still asked before the app quits", asked === "page,server", asked);
  await fresh(() => t.call("webview", "reload"));
  asked = await guards();
  t.check("…no more once another document took its place", asked === "server", asked);
  await t.call("app", "unsubscribeQuit", { token: "server" });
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
  await until(minimized);
  await open("harness-test://minimized");
  t.check("a link brings a minimized window back", await until(async () => !(await minimized())) && await has("harness-test://minimized"), await got());

  // -- the page's process dies before the page hears it
  if (linux) {
    const webProcess = () => Bun.spawnSync(["pgrep", "-P", String(process.pid), "WebKitWebProces"]).stdout.toString().trim().split("\n").filter(Boolean).map(Number);
    const terminated = t.waitEvent("webviewLifecycle", 4000);
    const back = await fresh(async () => {
      for (const pid of webProcess()) process.kill(pid, "SIGKILL");
      await open("harness-test://crash");
    });
    t.check("its process died: the page that comes back gets it", (await terminated)?.type === "terminated" && back && await has("harness-test://crash"), { terminated: await terminated, back, got: await got() });
  }

  // -- several windows: the main one's page
  const second = (await t.call("window", "create", { label: "links-second", width: 300, height: 200, path: "/?second" })).value?.windowId as number;
  await until(async () => (await got(second)) !== null);
  await open("harness-test://main-only");
  t.check("several windows: the main one", await has("harness-test://main-only"), await got());
  await t.sleep(200);
  t.check("…and only it", (await got(second))?.length === 0, await got(second));

  // -- the end of a sign-in that the second window started
  const state = "kJ3x_state-0123456789abcdef", callback = `harness-test://callback?code=secret&state=${state}`;
  const launches = () => (t.events.get("secondInstance") ?? []).map((e) => e.argv as string[]);
  await js(second, `__shell.expect(${JSON.stringify(state)}, "harness-test://callback"); 1`);
  await t.call("window", "minimize", { windowId: second });
  await until(() => minimized(second));
  await t.call("window", "hide", { windowId: main });
  await until(async () => !(await visible()));
  const launched = launches().length;
  await open(callback);
  t.check("a sign-in's link: the window that started it, in front", await until(async () => (await got(second))?.includes(callback)) && await until(async () => !(await minimized(second))), await got(second));
  await t.sleep(300);
  t.check("…no other window, not the server code, and the main window stays hidden", !(await got())?.includes(callback) && !told().includes(callback) && launches().length === launched && !(await visible()), { page: await got(), told: told(), launches: launches() });
  await open(callback, "harness-test://with-it");
  t.check("…nor with another link, that's for the main one", await has("harness-test://with-it") && !JSON.stringify([await got(), told(), launches()]).includes(state), { page: await got(), told: told(), launches: launches() });
  if (linux) t.check("…secondInstance has the rest of what the launch was for", launches().at(-1)?.join() === "app,harness-test://with-it", launches().at(-1));
  await t.call("window", "hide", { windowId: main });
  const about = `harness-test://note?about=${state}`;
  await open(about);
  t.check("a link that only mentions that state is like any other", await has(about) && !(await got(second))?.includes(about), await got());
  await js(main, `__shell.expect(${JSON.stringify(state)}); 1`);
  await js(second, "1");
  await open(`${callback}&n=2`);
  t.check("a page can't end another one's", await has(`${callback}&n=2`, second), await got(second));
  /** A link of the sign-in that nobody is told of. One that comes after it says that it had time to. */
  const dropped = async (n: number) => {
    const before = launches().length;
    await open(`${callback}&n=${n}`);
    await open(`harness-test://after-${n}`);
    return await has(`harness-test://after-${n}`) && launches().length === before + (linux ? 1 : 0) && !JSON.stringify([await got(), await got(second), told(), launches()]).includes(`&n=${n}`);
  };
  await js(second, `__shell.expect(${JSON.stringify(state)}); 1`);
  await js(second, "1");
  t.check("it's over: nobody gets a link that comes late", await dropped(3), { page: await got(), second: await got(second), told: told() });
  await js(second, `__shell.expect(${JSON.stringify(state)}, "harness-test://callback"); 1`);
  await fresh(() => t.call("webview", "reload", { windowId: second }), second);
  t.check("…nor when the page that waited for it is gone", await dropped(4), { page: await got(), second: await got(second), told: told() });
  await t.call("window", "hide", { windowId: main });
  await open("harness-test://hidden");
  t.check("a link brings a hidden window back", await until(visible) && await has("harness-test://hidden"), await got());

  // -- a sign-in that server code started
  const server = `harness-test://server?code=secret&state=${state}-2`, before = launches().length;
  await t.call("deepLink", "expect", { state: `${state}-2`, redirect: "harness-test://server" });
  await t.call("window", "hide", { windowId: main });
  await open(server);
  const last = await until(() => told().includes(server)) && t.events.get("openUrls")!.at(-1)!;
  t.check("the link of a sign-in that server code started: only it, and the main window comes back", last && last.signIn === true && await until(visible) && ![...(await got())!, ...(await got(second))!].includes(server) && launches().length === before, { last, page: await got(), launches: launches() });
  await t.call("deepLink", "expect", { state: `${state}-2` });
  await open(`${server}&n=2`, "harness-test://after-server");
  t.check("…and nobody once it's over", await has("harness-test://after-server") && !JSON.stringify([await got(), told()]).includes(`${server}&n=2`), { page: await got(), told: told() });

  // -- the main window goes: the next one is the main one
  await js(main, "sessionStorage.deaf = 1; 1");
  await open("harness-test://inherited");
  await has("harness-test://inherited");
  await t.call("window", "close", { windowId: main });
  t.check("its page never heard a link: the next window's gets it", await has("harness-test://inherited", main), await got(main));

  // -- a launch while the app is asked to quit
  if (linux) {
    t.check("each launch was answered", unanswered === 0, unanswered);
    const link = "harness-test://late", identifier = "dev.kitop.takeover";
    const run = (args: string[], env: Record<string, string>) =>
      Bun.spawn([process.execPath, new URL("../harness.ts", import.meta.url).pathname, new URL("./_takeover.ts", import.meta.url).pathname, ...args], {
        env: { ...process.env, HARNESS_WINDOW: JSON.stringify({ identifier, singleInstance: true, args }), ...env }, stdout: "pipe", stderr: "inherit",
      });
    for (const [decision, first, other] of [["cancel", [link], null], ["quit", null, [link]]] as const) {
      const app = run([], { QUIT: decision }), out = app.stdout.getReader();
      let said = "";
      const kill = setTimeout(() => app.kill(), 20_000);
      for (let next = await out.read(); !next.done && !(said += new TextDecoder().decode(next.value)).includes("QUITTING"); ) next = await out.read();
      const late = run([link], {});
      for (let next = await out.read(); !next.done; next = await out.read()) said += new TextDecoder().decode(next.value);
      const saw = (text: string) => { const line = /OPENED (.*)/.exec(text)?.[1]; return line ? JSON.parse(line) : null; };
      clearTimeout(kill);
      const result = { app: saw(said), late: saw(await new Response(late.stdout).text()) };
      t.check(decision === "cancel" ? "it stays: the link is for it, and the launch ends" : "it goes: the launch takes its place, with the link", JSON.stringify(result) === JSON.stringify({ app: first, late: other }), result);
    }
  }
};
