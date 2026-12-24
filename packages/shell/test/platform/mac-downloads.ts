// Where a download is before and after it ends on macOS: WebKit writes in the app's folder, and the app moves the file.
// What it's for, a user who refused the app their Downloads folder, can't be tested on a CI Mac: they run without
// System Integrity Protection, and macOS then protects no folder.
import { $ } from "bun";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Harness } from "../harness-worker.ts";
import { helpers, partials, serve, whole } from "./_mac-downloads.ts";

export default async (t: Harness) => {
  const { wv, start, ended, transferring } = helpers(t);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sd-mac-dl-"))), dir = `${root}/saved`;
  const { base, requests, stop } = serve();
  const ours = (id: string) => (existsSync(partials) ? readdirSync(partials) : []).filter((f) => f.includes(id));
  const isWhole = (path: string) => existsSync(path) && readFileSync(path).equals(whole);
  await wv("setDownloadDirectory", { path: dir });

  // -- the file only arrives whole
  let id = await start(`${base}/one.bin`);
  let going = await transferring(id);
  t.check("under way: `path` says where it will be, and nothing is there yet", going.path === `${dir}/one.bin` && readdirSync(dir).length === 0 && ours(id).length === 1, { going, dir: readdirSync(dir), ours: ours(id) });
  let end = await ended(id);
  t.check("finished: the whole file, and nothing left in the app's folder", end.state === "completed" && end.receivedBytes === whole.length && isWhole(`${dir}/one.bin`) && ours(id).length === 0, end);
  t.check("it's still marked as downloaded, for Gatekeeper", (await $`xattr -p com.apple.quarantine ${dir}/one.bin`.nothrow().quiet()).exitCode === 0);

  // -- the name is taken meanwhile
  const finished = t.waitEvent("downloadFinished", 10000);
  id = await start(`${base}/taken.bin`);
  await transferring(id);
  writeFileSync(`${dir}/taken.bin`, "mine"), writeFileSync(`${dir}/taken (1).bin`, "mine too");
  end = await ended(id);
  t.check("a file that took its name meanwhile stays, and the download takes the next number", end.path === `${dir}/taken (2).bin` && isWhole(end.path) && readFileSync(`${dir}/taken.bin`, "utf8") === "mine" && readFileSync(`${dir}/taken (1).bin`, "utf8") === "mine too", end);
  t.check("downloadFinished says the name it has", (await finished)?.path === end.path);

  // The next number may be where another one is going.
  const other = await start(`${base}/other.bin`, `${dir}/BOTH (1).bin`);
  id = await start(`${base}/both.bin`);
  await transferring(id);
  writeFileSync(`${dir}/both.bin`, "mine");
  const ends = [await ended(id), await ended(other)];
  t.check("…and not the one another download has", ends[0]!.path === `${dir}/both (2).bin` && ends[1]!.path === `${dir}/BOTH (1).bin` && ends.every((e) => e.state === "completed" && isWhole(e.path)), ends);
  const long = "n".repeat(251);
  writeFileSync(`${dir}/${long}.bin`, "mine");
  end = await ended(await start(`${base}/${long}.bin`));
  t.check("a name as long as a name can be makes room for the number", end.state === "completed" && end.path === `${dir}/${long.slice(4)} (1).bin` && isWhole(end.path), end);

  // -- replacing a file
  const target = `${root}/chosen/report.bin`;
  mkdirSync(`${root}/chosen`), writeFileSync(target, "the one before");
  id = await start(`${base}/report.bin`, target);
  await transferring(id);
  t.check("the file to replace is there during the transfer", readFileSync(target, "utf8") === "the one before");
  await wv("cancelDownload", { id });
  await ended(id);
  t.check("…and after a cancel", readFileSync(target, "utf8") === "the one before" && readdirSync(`${root}/chosen`).length === 1, readdirSync(`${root}/chosen`));
  id = await start(`${base}/report.bin`, target);
  end = await ended(id);
  t.check("it's replaced once the new one is whole", end.state === "completed" && end.path === target && isWhole(target) && readdirSync(`${root}/chosen`).length === 1, end);
  await $`chflags uchg ${target}`;
  id = await start(`${base}/locked.bin`, target);
  end = await ended(id);
  await $`chflags nouchg ${target}`;
  t.check("a locked file: refused before the transfer", end.state === "interrupted" && end.receivedBytes === 0 && /locked/.test(end.error) && end.errorCode === "file" && ours(id).length === 0, end);

  // -- a folder it can't write in
  mkdirSync(`${root}/closed`), chmodSync(`${root}/closed`, 0o555);
  id = await start(`${base}/closed.bin`, `${root}/closed/x.bin`);
  end = await ended(id);
  t.check("a folder that takes no file: refused before the transfer", end.state === "interrupted" && end.receivedBytes === 0 && !!end.error && end.errorCode === "file" && ours(id).length === 0, end);
  chmodSync(`${root}/closed`, 0o755);

  // -- a folder that closes during the transfer: what arrived isn't thrown away
  id = await start(`${base}/kept.bin`, `${root}/closed/kept.bin`);
  await transferring(id);
  chmodSync(`${root}/closed`, 0o555);
  end = await ended(id);
  t.check("it can't be moved to its place: interrupted, and the app has it", end.state === "interrupted" && end.errorCode === "file" && end.canResume === true && end.receivedBytes === whole.length && ours(id).length === 1, end);
  t.check("a resume says so again", (await wv("resumeDownload", { id })).ok === false && ours(id).length === 1);
  chmodSync(`${root}/closed`, 0o755);
  const again = (await wv("resumeDownload", { id })).value;
  t.check("…and moves it once it can, without another request", again?.state === "completed" && again.canResume === false && !("errorCode" in again) && isWhole(`${root}/closed/kept.bin`) && ours(id).length === 0 && requests.filter((r) => r.path === "/kept.bin").length === 1, again);

  // -- the app's folder can't be made
  renameSync(partials, `${partials}.away`), writeFileSync(partials, "");
  id = await start(`${base}/report.bin`, target);
  end = await ended(id);
  t.check("nowhere to write meanwhile: refused, and the file to replace stays", end.state === "interrupted" && end.errorCode === "file" && isWhole(target), end);
  rmSync(partials), renameSync(`${partials}.away`, partials);

  // -- an error page isn't the file
  const failed = t.waitEvent("downloadFailed", 6000);
  id = await start(`${base}/refused.bin`);
  end = await ended(id);
  t.check("downloadFailed has the code too", (await failed)?.errorCode === "http");
  t.check("HTTP 404 → interrupted, with no file", end.state === "interrupted" && /404/.test(end.error) && end.errorCode === "http" && end.canResume === false && !existsSync(`${dir}/refused.bin`), end);

  // -- the connection closes early
  id = await start(`${base}/cut.bin`);
  end = await ended(id);
  t.check("cut off: interrupted by the network, and nothing under its name", end.state === "interrupted" && end.errorCode === "network" && !existsSync(`${dir}/cut.bin`) && !ours(id).includes(id), { end, ours: ours(id) });

  // -- pause and resume
  id = await start(`${base}/paused.bin`);
  await transferring(id);
  const paused = (await wv("pauseDownload", { id })).value;
  t.check("paused: nothing in the user's folder, one checkpoint in the app's", paused?.state === "paused" && paused.canResume && !("errorCode" in paused) && !readdirSync(dir).some((f) => /paused|\.sd-/.test(f)) && ours(id).length === 1, { paused, dir: readdirSync(dir), ours: ours(id) });
  await wv("resumeDownload", { id });
  end = await ended(id);
  const ranges = requests.filter((r) => r.path === "/paused.bin");
  t.check("resumed: only the rest is asked for", ranges.length === 2 && Number(ranges[1]!.range) === paused.resumeBytes && paused.resumeBytes > 0, { ranges, paused });
  t.check("…and the file is whole", end.state === "completed" && end.path === `${dir}/paused.bin` && isWhole(end.path) && ours(id).length === 0, end);

  // -- another disk: the file is written beside its place, since this disk may have no room for it
  const image = `${root}/disk.dmg`, disk = `${root}/disk`, hidden = (id: string) => readdirSync(disk).filter((f) => f.includes(id));
  await $`hdiutil create -quiet -size 40m -fs HFS+ -volname sd-dl ${image} && hdiutil attach -quiet -nobrowse -mountpoint ${disk} ${image}`;
  try {
    writeFileSync(`${disk}/there.bin`, "the one before");
    id = await start(`${base}/there.bin`, `${disk}/there.bin`);
    await transferring(id);
    t.check("another disk: written there, and the file to replace stays meanwhile", readFileSync(`${disk}/there.bin`, "utf8") === "the one before" && hidden(id).length === 1 && ours(id).length === 0, readdirSync(disk));
    end = await ended(id);
    t.check("another disk: the whole file, and nothing else", end.state === "completed" && isWhole(`${disk}/there.bin`) && hidden(id).length === 0, { end, disk: readdirSync(disk) });
    await wv("setDownloadDirectory", { path: disk });
    id = await start(`${base}/mine.bin`);
    await transferring(id);
    await wv("pauseDownload", { id });
    writeFileSync(`${disk}/mine.bin`, "mine");
    await wv("resumeDownload", { id });
    end = await ended(id);
    t.check("another disk: a file put there during a pause stays", end.state === "completed" && end.path === `${disk}/mine (1).bin` && isWhole(end.path) && readFileSync(`${disk}/mine.bin`, "utf8") === "mine" && hidden(id).length === 0, { end, disk: readdirSync(disk) });
    await wv("setDownloadDirectory", { path: dir });

    // -- a pause, and a quit in the middle, that outlive the app
    for (const phase of ["1", "2"]) {
      const run = Bun.spawn([process.execPath, resolve(import.meta.dir, "../harness.ts"), resolve(import.meta.dir, "_mac-downloads-restart.ts")], { env: { ...process.env, DL_BASE: base, DL_DIR: dir, DL_DISK: disk, DL_PHASE: phase }, stdout: "pipe", stderr: "pipe" });
      const out = await new Response(run.stdout).text();
      const checks = out.split("\n").filter((l) => l.includes('"pass"')).map((l) => JSON.parse(l));
      for (const c of checks) t.check(`restart: ${c.name ?? c.check}`, c.pass, c);
      t.check(`restart: run ${phase} ended`, checks.length > 0 && (await run.exited) === 0, out.slice(-600));
      const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
      for (const f of readdirSync(disk)) if (f.startsWith(".sd-")) utimesSync(`${disk}/${f}`, old, old);
    }
  } finally {
    await $`hdiutil detach -quiet -force ${disk}`.nothrow();
  }

  await wv("setDownloadDirectory", { path: null });
  stop();
  rmSync(root, { recursive: true, force: true });
};
