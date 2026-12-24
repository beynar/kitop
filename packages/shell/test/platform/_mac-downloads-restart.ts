// Helper for mac-downloads.ts: the same app, run three times. The first run pauses a download and quits.
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import type { Harness } from "../harness-worker.ts";
import { helpers, partials, whole } from "./_mac-downloads.ts";

const { DL_BASE: base, DL_DIR: dir, DL_DISK: disk, DL_PHASE: phase } = process.env as Record<string, string>, ids = `${dir}/../ids.json`;
// What a crash can leave, and what isn't a download's.
const id0 = "dl-00000000-0000-0000-0000-00000000000", orphans = [`${id0}1`, `.sd-${id0}1.resume-prefix`], recent = `${id0}2`, theirs = ["report.pdf", `${id0}3`];
export default async (t: Harness) => {
  const { wv, start, transferring, ended, until } = helpers(t);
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
    // mac-downloads.ts makes it one of 0.1.6's.
    const older = await start(`${base}/older.bin`);
    await transferring(older);
    t.check("first run: another one paused", (await wv("pauseDownload", { id: older })).value?.canResume === true);
    // Quits in the middle of one.
    const lost = await start(`${base}/lost.bin`, `${disk}/lost.bin`);
    await transferring(lost);
    t.check("first run: quits with a download on another disk", readdirSync(disk).some((f) => f.includes(lost)), readdirSync(disk));
    writeFileSync(ids, JSON.stringify({ id, kept, lost, older }));
    for (const f of [...orphans, recent, "report.pdf"]) writeFileSync(`${partials}/${f}`, "x");
    mkdirSync(`${partials}/${id0}3`, { recursive: true });
    const old = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    for (const f of readdirSync(partials)) if (f !== recent) utimesSync(`${partials}/${f}`, old, old);
    await t.sleep(300); // the history is written by another process
    return;
  }
  const { id, kept, lost, older } = JSON.parse(readFileSync(ids, "utf8")), at = `${partials}/${older}`;
  if (phase === "3") {
    const cut = (await wv("getDownload", { id: older })).value, size = statSync(at).size;
    t.check("third run: 0.1.6's, cut off by the quit, left more than its checkpoint", cut?.state === "interrupted" && cut.canResume === true && size > cut.resumeBytes && size < whole.length, { cut, size });
    const left = readFileSync(at), next = `${at} (1)`;
    renameSync(at, `${at}.away`);
    for (const [what, mine] of [["another file as long", Buffer.alloc(size, 99)], ["the whole file, from elsewhere", whole]] as const) {
      writeFileSync(at, mine);
      const no = await wv("resumeDownload", { id: older });
      t.check(`third run: ${what} stays, and the resume is refused`, no.ok === false && readFileSync(at).equals(mine), no);
    }
    renameSync(`${at}.away`, at), appendFileSync(at, "a row of mine");
    const back = await wv("resumeDownload", { id: older });
    t.check("third run: resumed", back.value?.state === "downloading", back);
    t.check("third run: what was there stays under the next number, with what the user added", readFileSync(next).equals(Buffer.concat([left, Buffer.from("a row of mine")])));
    // Changed without a change of its size, while the next number is where another download is going.
    await until(older, (r) => r.state === "downloading" && r.receivedBytes >= back.value.receivedBytes + 200000);
    const paused = (await wv("pauseDownload", { id: older })).value, edited = readFileSync(at);
    edited.fill(99, edited.length - 5), writeFileSync(at, edited);
    const second = `${at} (2)`, third = `${at} (3)`, other = await start(`${base}/other.bin`, second);
    await transferring(other);
    t.check("third run: it's paused past its checkpoint, and so is the other one", paused?.canResume === true && edited.length > paused.resumeBytes && (await wv("pauseDownload", { id: other })).value?.canResume === true && !existsSync(second), paused);
    const again = await wv("resumeDownload", { id: older }), more = await wv("resumeDownload", { id: other }), end = await ended(older), theEnd = await ended(other);
    t.check("third run: both are whole", again.ok && more.ok && end.path === at && theEnd.path === second && [end, theEnd].every((e) => e.state === "completed" && readFileSync(e.path).equals(whole)), { again, more, end, theEnd });
    t.check("third run: what the user changed has a number no other download is going to", existsSync(third) && readFileSync(third).equals(edited), readdirSync(partials));
    const all = [at, next, second, third];
    t.check("nothing else is left of it", readdirSync(partials).filter((f) => f.includes(older)).sort().join() === all.map((p) => p.slice(partials.length + 1)).join(), readdirSync(partials));
    return all.forEach((p) => rmSync(p));
  }
  const was = (await wv("getDownload", { id })).value;
  t.check("second run: still paused, and says nothing of how it's stored", was?.state === "paused" && was.canResume === true && !("partialPath" in was) && !("replaces" in was), was);
  // The app does it in the background once it has started.
  const left = () => orphans.some((f) => existsSync(`${partials}/${f}`)) || readdirSync(disk).some((f) => f.includes(lost));
  for (const end = Date.now() + 10000; left() && Date.now() < end; ) await t.sleep(50);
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
  // Quits in the middle of 0.1.6's.
  const again = await wv("resumeDownload", { id: older }), from = again.value?.receivedBytes;
  const going = await until(older, (r) => r.state === "downloading" && r.receivedBytes >= from + 200000);
  t.check("second run: 0.1.6's is resumed", going?.state === "downloading" && going.receivedBytes > from, { again, going });
};
