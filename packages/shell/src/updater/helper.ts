/**
 * The post-exit swap helper. A running executable cannot be replaced safely in
 * place on every OS, so apply() writes a tiny script, starts it detached, and
 * quits. The script waits for our PID to disappear, swaps files (keeping the
 * previous ones as `<name>.kitop-old`), writes the state file, and optionally
 * relaunches. If anything fails it restores what it already moved.
 *
 * The machine can stop at any point, so what can fail or take time comes first,
 * with the install untouched: the new files go to `via`, next to their place,
 * and the state is written next to its own. Then there are only renames. A file
 * takes a single atomic one, for its backup is made before (a hard link, or a
 * copy). A folder takes two, one right after the other, and so does each file
 * on Windows.
 *
 * All values are embedded as quoted literals (no argument parsing in the
 * script); quoting is single-quote based for both sh and PowerShell.
 */
import { readFileSync } from "node:fs";
import type { Move } from "./state.ts";

/** How long the helper waits for the app to exit, by default. */
export const HELPER_WAIT_SEC = 120;

export type PlannedMove = Move & { via: string };

export interface HelperPlan {
	waitPid: number;
	waitTimeoutSec: number;
	moves: PlannedMove[];
	statePath: string;
	logPath: string;
	/** Precomputed state JSON written on each outcome. */
	appliedJson: string;
	failedTimeoutJson: string;
	failedSwapJson: string;
	/** argv to relaunch the app with, or null. */
	relaunch: string[] | null;
	/** macOS: instead, if nobody has touched the Mac since. */
	inFront?: InFront;
	relaunchCwd: string;
	/** Whoever makes this file opens the app: the helper, or a launch made meanwhile (giveWay() in index.ts). After the
	 *  state is written. It holds that process, then OPENED: if it dies in between, the other one opens it. */
	claimPath: string;
}

export const OPENED = "opened";

export interface InFront {
	/** In ms. */
	since: number;
	argv: string[];
}

export function shQuote(s: string): string {
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function psQuote(s: string): string {
	return `'${s.replace(/'/g, "''")}'`;
}

/** Starts the app. Whether it comes to the front is settled here, with how it's opened: macOS doesn't let an
 *  app opened in the background come there by its own asking. Seconds, rounded so that a doubt leaves it behind. */
export function shLaunch(argv: string[], inFront?: InFront): string {
	const run = (command: string[]) => `nohup ${command.map(shQuote).join(" ")} >/dev/null 2>&1 &`;
	if (!inFront) return run(argv);
	const idle = `$(/usr/sbin/ioreg -c IOHIDSystem -r -d 1 2>/dev/null | /usr/bin/awk '/"HIDIdleTime"/ { print int($NF / 1000000000); exit }')`;
	return `if [ "${idle}" -gt $(( $(date +%s) - ${Math.floor(inFront.since / 1000)} )) ] 2>/dev/null; then ${run(inFront.argv)} else ${run(argv)} fi`;
}

export function renderShHelper(p: HelperPlan): string {
	const q = shQuote;
	const exists = (path: string) => `{ [ -e ${q(path)} ] || [ -L ${q(path)} ]; }`;
	const relaunch = p.relaunch
		? `  if (set -C; : >${q(p.claimPath)}) 2>/dev/null; then echo $$ >${q(p.claimPath)}
  elif [ -e ${q(p.claimPath)} ]; then
    by=$(cat ${q(p.claimPath)})
    case "$by" in *[!0-9]*|'') by=$$;; esac
    if kill -0 "$by" 2>/dev/null; then log "opened meanwhile, by the user"; return; fi
  fi
  log "relaunching"\n  (cd ${q(p.relaunchCwd)} && ${p.inFront ? `{ ${shLaunch(p.relaunch, p.inFront)}; }` : shLaunch(p.relaunch)})
  echo ${OPENED} >${q(p.claimPath)}`
		: "  :";
	const restore = [...p.moves]
		.map((m, i) => ({ m, i }))
		.reverse()
		.map(
			// The last `rm`: a file nothing has replaced yet has two names, and `mv` can leave them both.
			({ m, i }) => `  if ${exists(m.backup)}; then
    if [ -d ${q(m.dest)} ] || [ -d ${q(m.backup)} ]; then
      if ${exists(m.dest)}; then rm -rf ${q(m.via)}; mv -f ${q(m.dest)} ${q(m.via)}; fi && mv -f ${q(m.backup)} ${q(m.dest)}
    else
      mv -f ${q(m.backup)} ${q(m.dest)} && rm -f ${q(m.backup)}
    fi
  elif [ "$DONE_${i}" = 1 ]; then
    rm -rf ${q(m.dest)}
  fi
  rm -rf ${q(m.via)} ${q(`${m.backup}.tmp`)}`,
		)
		.join("\n");
	const stage = p.moves.map((m) => `rm -rf ${q(m.via)} && mv -f ${q(m.src)} ${q(m.via)} || fail`).join("\n");
	const link = p.moves
		.map((m) => {
			const copy = `{ cp -p ${q(m.dest)} ${q(`${m.backup}.tmp`)} && mv -f ${q(`${m.backup}.tmp`)} ${q(m.backup)}; }`;
			return `if [ -f ${q(m.dest)} ] && [ ! -L ${q(m.dest)} ] && [ ! -d ${q(m.via)} ]; then
  ln -f ${q(m.dest)} ${q(m.backup)} 2>/dev/null || ${copy} || fail
fi`;
		})
		.join("\n");
	const swap = p.moves
		.map(
			(m, i) => `if ${exists(m.dest)} && ! ${exists(m.backup)}; then mv -f ${q(m.dest)} ${q(m.backup)} || fail; fi
mv -f ${q(m.via)} ${q(m.dest)} || fail
DONE_${i}=1`,
		)
		.join("\n");
	return `#!/bin/sh
# kitop updater helper (generated; safe to delete).
STATE=${q(p.statePath)}
exec >>${q(p.logPath)} 2>&1
log() { echo "[$(date '+%Y-%m-%dT%H:%M:%S')] $*"; }
write_state() { printf '%s\\n' "$1" > "$STATE.tmp" && mv -f "$STATE.tmp" "$STATE"; }
relaunch() {
${relaunch}
}
${p.moves.map((_, i) => `DONE_${i}=0`).join("\n")}
restore() {
  log "swap failed, restoring previous files"
${restore || "  :"}
}
fail() { restore; rm -f "$STATE.next"; write_state ${q(p.failedSwapJson)}; relaunch; exit 1; }
# Nothing moved yet. restore() must not run: it would put this stale backup in place of the install.
stale() { log "cannot remove the old backup $1"; write_state ${q(p.failedSwapJson)}; relaunch; exit 1; }

echo $$ >"$STATE.pid"
log "helper $$ waiting for pid ${p.waitPid}"
deadline=$(( $(date +%s) + ${p.waitTimeoutSec} ))
while kill -0 ${p.waitPid} 2>/dev/null; do
  if [ "$(date +%s)" -ge "$deadline" ]; then
    log "timed out waiting for pid ${p.waitPid}"
    write_state ${q(p.failedTimeoutJson)}
    exit 1
  fi
  sleep 0.1
done

# Everything that can fail or take time, with the install as it was. Stale backups from an older
# update go first, then the new files come next to the old ones.
${p.moves.map((m) => `rm -rf ${q(m.backup)}\nif ${exists(m.backup)}; then stale ${q(m.backup)}; fi`).join("\n")}
${stage}
printf '%s\\n' ${q(p.appliedJson)} > "$STATE.next" || fail
# The backup of a file: one rename then replaces it, and it's never missing.
${link}

# From here on, only renames.
${swap}
# Without it, nothing would count the starts of the new version: it doesn't run.
mv -f "$STATE.next" "$STATE" || fail
log "applied"
relaunch
rm -f "$0"
exit 0
`;
}

export function renderPs1Helper(p: HelperPlan): string {
	const q = psQuote;
	let relaunch = "  # relaunch not requested";
	if (p.relaunch) {
		const [exe, ...args] = p.relaunch;
		const argList = args.length ? ` -ArgumentList @(${args.map(q).join(", ")})` : "";
		relaunch = `  $mine = $false
  try {
    $claim = [System.IO.File]::Open(${q(p.claimPath)}, 'CreateNew')
    $mine = $true
    try { $me = [System.Text.Encoding]::ASCII.GetBytes("$PID"); $claim.Write($me, 0, $me.Length) } finally { $claim.Close() }
  } catch {}
  if (-not $mine -and (Test-Path -LiteralPath ${q(p.claimPath)})) {
    $by = 0
    try { [void][int]::TryParse([System.IO.File]::ReadAllText(${q(p.claimPath)}), [ref]$by) } catch {}
    if ($by -eq 0 -or (Get-Process -Id $by -ErrorAction SilentlyContinue)) { Log 'opened meanwhile, by the user'; return }
  }
  Log 'relaunching'\n  Start-Process -FilePath ${q(exe!)}${argList} -WorkingDirectory ${q(p.relaunchCwd)}
  try { [System.IO.File]::WriteAllText(${q(p.claimPath)}, '${OPENED}') } catch {}`;
	}
	const restore = [...p.moves]
		.map((m, i) => ({ m, i }))
		.reverse()
		.map(
			({ m, i }) => `  if ($script:done[${i}]) { Remove-Path ${q(m.via)}; Move-Retry ${q(m.dest)} ${q(m.via)} }
  if ($script:saved[${i}]) { Move-Retry ${q(m.backup)} ${q(m.dest)} }
  Remove-PathQuiet ${q(m.via)}`,
		)
		.join("\n");
	const swap = p.moves
		.map(
			(m, i) => `  if (Test-Path -LiteralPath ${q(m.dest)}) { Move-Retry ${q(m.dest)} ${q(m.backup)}; $script:saved[${i}] = $true }
  Move-Retry ${q(m.via)} ${q(m.dest)}; $script:done[${i}] = $true`,
		)
		.join("\n");
	return `# kitop updater helper (generated; safe to delete).
$ErrorActionPreference = 'Stop'
$StatePath = ${q(p.statePath)}
$LogPath = ${q(p.logPath)}
# On a full disk, a line less in the log must not keep the app from coming back.
function Log([string]$m) { try { Add-Content -LiteralPath $LogPath -Value ("[{0}] {1}" -f (Get-Date -Format o), $m) } catch {} }
# The app, opened meanwhile, reads it: retry. In one step, or in two where the disk can't.
function Put-State([string]$from) {
  for ($i = 0; ; $i++) {
    try {
      if (Test-Path -LiteralPath $StatePath) {
        if ($i % 2 -eq 0) { [System.IO.File]::Replace($from, $StatePath, [NullString]::Value); return }
        Remove-Item -LiteralPath $StatePath -Force
      }
      Move-Item -LiteralPath $from -Destination $StatePath
      return
    } catch {
      if ($i -ge 40) { throw }
      Start-Sleep -Milliseconds 50
    }
  }
}
function Write-State([string]$json) {
  [System.IO.File]::WriteAllText("$StatePath.tmp", $json)  # UTF-8 without BOM
  Put-State "$StatePath.tmp"
}
function Remove-PathQuiet([string]$p) {
  if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction SilentlyContinue }
}
function Remove-Path([string]$p) {
  Remove-PathQuiet $p
  if (Test-Path -LiteralPath $p) { throw "cannot remove $p" }
}
# Files can stay locked briefly after exit (AV scanners, WebView2 children): retry.
function Move-Retry([string]$src, [string]$dst) {
  for ($i = 0; $i -lt 40; $i++) {
    try { Move-Item -LiteralPath $src -Destination $dst -ErrorAction Stop; return }
    catch { Start-Sleep -Milliseconds 250 }
  }
  throw "cannot move $src -> $dst"
}
function Relaunch {
${relaunch}
}
# By move: the backup is this update's own, the new file is in place.
$script:saved = @{}
$script:done = @{}
function Restore {
  Log 'swap failed, restoring previous files'
${restore || "  # nothing to restore"}
}

$TargetPid = ${p.waitPid}
try { [System.IO.File]::WriteAllText("$StatePath.pid", "$PID") } catch {}
Log "helper $PID waiting for pid $TargetPid"
$deadline = (Get-Date).AddSeconds(${p.waitTimeoutSec})
while (Get-Process -Id $TargetPid -ErrorAction SilentlyContinue) {
  if ((Get-Date) -gt $deadline) {
    Log "timed out waiting for pid $TargetPid"
    Write-State ${q(p.failedTimeoutJson)}
    exit 1
  }
  Start-Sleep -Milliseconds 100
}

try {
  # Everything that can fail or take time, with the install as it was: stale backups from an older
  # update go, the new files come next to the old ones, the state is written.
${p.moves.map((m) => `  Remove-Path ${q(m.backup)}`).join("\n")}
${p.moves.map((m) => `  Remove-Path ${q(m.via)}\n  Move-Retry ${q(m.src)} ${q(m.via)}`).join("\n")}
  [System.IO.File]::WriteAllText("$StatePath.next", ${q(p.appliedJson)})
  # From here on, only renames.
${swap}
  # Without it, nothing would count the starts of the new version: it doesn't run.
  Put-State "$StatePath.next"
  Log 'applied'
} catch {
  Log "error: $_"
  try { Restore } catch { Log "restore error: $_" }
  try { Write-State ${q(p.failedSwapJson)} } catch { Log "state error: $_" }
  Remove-PathQuiet "$StatePath.next"
  Relaunch
  exit 1
}
Relaunch
Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue
exit 0
`;
}

export function windowsPowerShell(): string {
	return `${process.env.SystemRoot || "C:\\Windows"}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

/** What the app runs on Windows to start a helper that outlives it, and that prints the helper's pid.
 *  Spawned `detached`, PowerShell has no console and exits at once without running anything. Spawned
 *  without it, the child dies with the app, in libuv's job. So a short-lived PowerShell, which the app
 *  waits for, starts the helper out of the app's reach. */
export function windowsLauncher(command: string[], cwd?: string): string[] {
	const [exe, ...args] = command;
	const list = args.map((a) => psQuote(/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(", ");
	const where = cwd ? ` -WorkingDirectory ${psQuote(cwd)}` : "";
	return [exe!, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", `(Start-Process -PassThru -WindowStyle Hidden -FilePath ${psQuote(exe!)} -ArgumentList ${list}${where}).Id`];
}

/** argv used to start the helper script. */
export function helperCommand(platform: string, scriptPath: string): string[] {
	if (platform === "win32") {
		return [windowsPowerShell(), "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", scriptPath];
	}
	return ["/bin/sh", scriptPath];
}

/** Whether this process is that script. Its number can be another one's, once it's gone. */
export function runs(pid: number, scriptPath: string): boolean {
	try {
		if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes(scriptPath);
		const windows = process.platform === "win32";
		const command = windows ? [`${process.env.SystemRoot || "C:\\Windows"}\\System32\\tasklist.exe`, "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"] : ["/bin/ps", "-ww", "-o", "command=", "-p", String(pid)];
		return Bun.spawnSync(command, { windowsHide: true }).stdout.toString().includes(windows ? "powershell.exe" : scriptPath);
	} catch {
		return false;
	}
}
