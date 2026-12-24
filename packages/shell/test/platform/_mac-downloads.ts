// Shared by mac-downloads.ts and the two runs it starts: a server that sends slowly, says the length, and
// answers ranges, which is what WebKit needs to resume.
import { homedir } from "node:os";
import type { Harness } from "../harness-worker.ts";

const CHUNK = 64 * 1024, COUNT = 30;
export const whole = Buffer.concat(Array.from({ length: COUNT }, (_, i) => Buffer.alloc(CHUNK, i + 1)));
export const partials = `${homedir()}/Library/Application Support/dev.kitop.harness/kitop-downloads`;

export function serve(port = 0) {
  const requests: { path: string; range: string | null }[] = [];
  type Conn = { path: string; at: number; pending: Buffer; timer?: Timer };
  const pump = (s: any) => {
    const c: Conn = s.data;
    while (c.pending.length) {
      const n = s.write(c.pending);
      c.pending = c.pending.subarray(n);
      if (c.pending.length) return;
    }
    if (c.at >= whole.length) return void s.end();
    c.timer ??= setTimeout(() => {
      c.timer = undefined;
      c.pending = whole.subarray(c.at, c.at + CHUNK);
      c.at += c.pending.length;
      pump(s);
    }, 60);
  };
  const server = Bun.listen<Conn>({
    hostname: "127.0.0.1",
    port,
    socket: {
      data(s, buf) {
        if (s.data?.path) return;
        const text = buf.toString("latin1"), path = text.split(" ")[1]!;
        const range = /^range: *bytes=(\d+)-/im.exec(text)?.[1] ?? null;
        requests.push({ path, range });
        s.data = { path, at: Number(range ?? 0), pending: Buffer.alloc(0) };
        if (path.startsWith("/refused")) {
          s.write("HTTP/1.1 404 Not Found\r\nContent-Type: application/x-thing\r\nContent-Length: 14\r\nConnection: close\r\n\r\nthe error page");
          return void s.end();
        }
        // Says the whole length, sends some and hangs up.
        if (path === "/cut.bin") {
          s.write(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\nContent-Type: application/x-thing\r\nContent-Length: ${whole.length}\r\nConnection: close\r\n\r\n`), whole.subarray(0, 1000)]));
          s.flush();
          return void setTimeout(() => s.end(), 300);
        }
        const name = path.slice(1);
        s.write(`HTTP/1.1 ${range ? "206 Partial Content" : "200 OK"}\r\nContent-Type: application/x-thing\r\nContent-Disposition: attachment; filename="${name}"\r\nAccept-Ranges: bytes\r\nETag: "same"\r\nLast-Modified: Thu, 01 Oct 2026 10:00:00 GMT\r\n` +
          (range ? `Content-Range: bytes ${range}-${whole.length - 1}/${whole.length}\r\n` : "") + `Content-Length: ${whole.length - Number(range ?? 0)}\r\nConnection: close\r\n\r\n`);
        pump(s);
      },
      drain: pump,
      close(s) { if (s.data?.timer) clearTimeout(s.data.timer); },
    },
  });
  return { base: `http://127.0.0.1:${server.port}`, requests, stop: () => server.stop(true) };
}

export function helpers(t: Harness) {
  const wv = (op: string, args: Record<string, unknown> = {}) => t.call("webview", op, args);
  const until = async (id: string, ok: (r: any) => boolean, ms = 10000) => {
    let r: any;
    for (const end = Date.now() + ms; Date.now() < end; await t.sleep(15)) {
      r = (await wv("getDownload", { id })).value;
      if (r && ok(r)) return r;
    }
    return r;
  };
  return {
    wv, until,
    start: async (url: string, path?: string) => (await wv("download", { url, ...(path ? { path } : {}) })).value?.id as string,
    ended: (id: string) => until(id, (r) => !["requested", "downloading", "pausing", "finishing"].includes(r.state)),
    transferring: (id: string) => until(id, (r) => r.state === "downloading" && r.receivedBytes >= 2 * CHUNK),
  };
}
