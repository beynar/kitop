// Verify the composited window in Xvfb. A WebKit screenshot cannot see a native layer.
import { afterAll, expect, test } from "bun:test";
import { dlopen, FFIType } from "bun:ffi";
import { resolve } from "node:path";

const { ptr, i32, u32, u64 } = FFIType;
const x11 = dlopen("libX11.so.6", {
  XOpenDisplay: { args: [ptr], returns: ptr },
  XDefaultRootWindow: { args: [ptr], returns: u64 },
  XGetImage: { args: [ptr, u64, i32, i32, u32, u32, u64, i32], returns: ptr },
  XGetPixel: { args: [ptr, i32, i32], returns: u64 },
  XDestroyImage: { args: [ptr], returns: i32 },
  XCloseDisplay: { args: [ptr], returns: i32 },
}).symbols;
const display = x11.XOpenDisplay(null)!;
afterAll(() => { x11.XCloseDisplay(display); });
const root = x11.XDefaultRootWindow(display);
const splash = 0x3050d0, page = 0x107035;

// session.sh uses a 1920 × 1080 screen and a centred 640 × 420 client.
function pixel() {
  const image = x11.XGetImage(display, root, 720, 410, 1, 1, 0xffffffn, 2)!;
  const rgb = Number(x11.XGetPixel(image, 0, 0));
  x11.XDestroyImage(image);
  return rgb;
}

async function waitFor(rgb: number, timeout = 5000) {
  const end = Date.now() + timeout;
  while (pixel() !== rgb && Date.now() < end) await Bun.sleep(16);
  expect(pixel()).toBe(rgb);
}

// Hold the document response until the test has seen the splash. Each fresh
// process gets exactly one main window. There is no SvelteKit client in this page.
async function launch(delay: number, check: (send: () => void) => Promise<void>, pending = false) {
  const gate = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch() {
      await gate.promise;
      const meta = pending ? '<meta name="desktop-panes" content="pending">' : "";
      return new Response(`<!doctype html>${meta}<style>body{background:#107035}</style>`, { headers: { "content-type": "text/html" } });
    },
  });
  const opts = {
    appName: "Splash", width: 640, height: 420, url: server.url.href,
    readyTimeoutMs: pending ? 1200 : 8000, splash: { light: splash, dark: splash, delay, fadeDuration: 0, width: 96 },
  };
  const arch = process.arch === "arm64" ? "arm64" : "x86_64";
  const lib = process.env.KITOP_LIBSHELL ?? resolve(import.meta.dir, `../../native/build/linux-${arch}/libshell.so`);
  const child = Bun.spawn([process.execPath, "-e", `
    import { openNative, cstr } from "./src/ffi.ts";
    const ui = openNative(${JSON.stringify(lib)});
    ui.shell_window_create(cstr(${JSON.stringify(JSON.stringify(opts))}));
    ui.shell_run();
  `], { cwd: resolve(import.meta.dir, "../.."), stderr: "inherit" });
  try {
    await check(gate.resolve);
  } finally {
    gate.resolve();
    child.kill();
    await child.exited;
    await server.stop(true);
    // Let openbox unmap the window before launching another.
    const end = Date.now() + 1000;
    while ([splash, page].includes(pixel()) && Date.now() < end) await Bun.sleep(16);
  }
}

test("the launch layer covers a slow document until the page can paint", () =>
  launch(0, async (send) => {
    await waitFor(splash);
    send();
    await waitFor(page);
  }));

test("a fast page can reveal without waiting for the delay or an unmapped view's animation frame", () =>
  launch(6000, async (send) => {
    send();
    await waitFor(page, 4000);
  }));

test("the window timeout still releases the splash if a pane never signals", () =>
  launch(0, async (send) => {
    await waitFor(splash);
    send();
    await Bun.sleep(150);
    expect(pixel()).toBe(splash);
    await waitFor(page);
  }, true));
