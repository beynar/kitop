// Helper for mac-downloads.ts: the same app, run twice. The first run pauses a download and quits.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import type { Harness } from "../harness-worker.ts";
import { helpers, partials, whole } from "./_mac-downloads.ts";

const { DL_BASE: base, DL_DIR: dir, DL_DISK: disk, DL_PHASE: phase } = process.env as Record<string, string>, ids = `${dir}/../ids.json`;
// What a crash can leave, and what isn't a download's.
const id0 = "dl-00000000-0000-0000-0000-00000000000", orphans = [`${id0}1`, `.sd-${id0}1.resume-prefix`], recent = `${id0}2`, theirs = ["report.pdf", `${id0}3`];
export default async (t: Harness) => {
  const { wv, start, transferring, ended } = helpers(t);
  if (phase === "1") {
    await wv("setDownloadDirectory", { path: dir });
    const id = await start(`${base}/restart.bin`);
    await transferring(id);
    t.check("first run: paused", (await wv("pauseDownload", { id })).value?.canResume === true);
    // Whole, and nowhere to go.
    mkdirSync(`${dir}/later`, { recursive: true });
    const kept = await start(`${base}/later.bin`, `${dir}/later/later.bin`);
    await transferring(kept);
    chmodSync(`${dir}/later`, 0o555);
    await ended(kept);
    // Quits in the middle of one.
    const lost = await start(`${base}/lost.bin`, `${disk}/lost.bin`);
    await transferring(lost);
    t.check("first run: quits with a download on another disk", readdirSync(disk).some((f) => f.includes(lost)), readdirSync(disk));
    writeFileSync(ids, JSON.stringify({ id, kept, lost }));
    for (const f of [...orphans, recent, "report.pdf"]) writeFileSync(`${partials}/${f}`, "x");
    mkdirSync(`${partials}/${id0}3`, { recursive: true });
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    for (const f of readdirSync(partials)) if (f !== recent) utimesSync(`${partials}/${f}`, old, old);
    await t.sleep(300); // the history is written by another process
    return;
  }
  const { id, kept, lost } = JSON.parse(readFileSync(ids, "utf8"));
  const was = (await wv("getDownload", { id })).value;
  t.check("second run: still paused, and says nothing of how it's stored", was?.state === "paused" && was.canResume === true && !("partialPath" in was) && !("replaces" in was), was);
  t.check("what a crash left is gone, the rest stays", !orphans.some((f) => existsSync(`${partials}/${f}`)) && [recent, ...theirs].every((f) => existsSync(`${partials}/${f}`)), readdirSync(partials));
  t.check("…on the other disk too", !existsSync(`${disk}/lost.bin`) && !readdirSync(disk).some((f) => f.includes(lost)) && (await wv("getDownload", { id: lost })).value?.state === "interrupted", readdirSync(disk));
  const back = await wv("resumeDownload", { id });
  t.check("second run: resumed", back.value?.state === "downloading", back);
  const done = await ended(id);
  t.check("the file is whole, where it was going", done.state === "completed" && done.path === `${dir}/restart.bin` && readFileSync(done.path).equals(whole), done);
  chmodSync(`${dir}/later`, 0o755);
  const later = (await wv("resumeDownload", { id: kept })).value;
  t.check("second run: the one that was whole only had to be moved", later?.state === "completed" && readFileSync(`${dir}/later/later.bin`).equals(whole), later);
  t.check("nothing of them is left in the app's folder", !readdirSync(partials).some((f) => f.includes(id) || f.includes(kept)), readdirSync(partials));
  for (const f of [recent, ...theirs]) rmSync(`${partials}/${f}`, { recursive: true });
};
