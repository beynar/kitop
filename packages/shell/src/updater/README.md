# Auto-updater

`kitop/updater` works with static hosting (S3, R2, GitHub Releases, any CDN). The release manifest is signed, and every archive is pinned by its hash. Files are swapped by a helper that runs after the app exits, and an update that never confirms a healthy start is rolled back automatically.

The design follows Electrobun's updater (a static `update.json`, full archives, and a swap helper that runs after exit, with rollback), with one gap closed: **Electrobun signs neither the manifest nor the archives; this updater does.**

```
src/updater/
  index.ts      createUpdater(): check / download / apply / confirm / rollbackIfNeeded / restart
  manifest.ts   schema, canonical JSON, Ed25519 sign/verify
  crypto.ts     Ed25519 (WebCrypto, node:crypto fallback), PEM
  download.ts   streaming download with SHA-256 + size enforcement
  archive.ts    tar.zst / tar.gz extraction & creation (system tar + Bun zstd)
  helper.ts     generated swap helper (sh on macOS/Linux, PowerShell on Windows)
  platform.ts   platform keys, data dirs, install location
  state.ts      state.json, failure.json
  scene.ts      where the app's windows were, for an install in the background
  interrupts.ts what an install in the background would cut short
  install.ts    the app's one install, shared by its server code and its pages: progress, cancel
  routes.ts     the same for pages, over the app's server
  events.ts     what the app is told: progress, failures
  applications.ts   `update.moveToApplications`: at launch, before all of the above (macOS)
scripts/updater-cli.ts   keygen / sign / verify / pack / make-manifest
```

## Security model

1. **Signed manifest.** `update.json` carries an Ed25519 `signature`. The signed bytes are:

   ```
   UTF-8( "kitop/update-manifest/v1\n" + canonicalize(manifest minus "signature") )
   ```

   `canonicalize` produces JSON with object keys sorted recursively (JS default string order), no whitespace, and `undefined` members dropped. Non-finite numbers are rejected. The signature covers every field, including unknown and future ones (`patches`). Because verification re-serializes the parsed object, pretty-printing or reordering the file does not break it, while changing any value does. The context prefix provides domain separation, so the key's signatures cannot be replayed in another protocol.

   The client verifies the signature **before** reading any field. It then checks that `name` equals `appName`, that `channel` equals the configured channel (so a signed beta manifest can't be pushed to stable users), and that `version` is **strictly newer** than the current version (so replaying an old signed manifest can't downgrade anyone).

2. **Hash pinning.** Each artifact pins `sha256` and `size` inside the signed manifest. The download is hashed while it streams. The byte count is enforced during the stream: an oversized body is cut off, not written to disk. Size and hash are verified before the file is renamed into place, and nothing is extracted until both match. A compromised CDN or a MITM can therefore only cause a failed update, not a malicious one.

3. **HTTPS is still recommended.** The signature and hashes give integrity without TLS, but TLS still adds:
   - privacy: who updates, and which version they run;
   - some resistance to *freeze* attacks, where an attacker keeps serving an old but validly signed manifest so users never see a fix.

   `releasedAt` is signed, so you can add a staleness policy on top (for example, warn if the newest manifest is older than N days).

4. **The private key never ships.** The app embeds only the 32-byte public key (base64). Keep the private key in your CI secret store (`--key-env`).

5. **Key rotation.** `publicKey` accepts an array, and a manifest is valid if *any* listed key verifies it. To rotate:
   1. ship a release that embeds `[oldKey, newKey]`, still signed with `oldKey`;
   2. once most users are on it, sign releases with `newKey`;
   3. later, drop `oldKey` from the embedded list.

   For a compromised key, run the same steps urgently, then publish a `minimumVersion` so stragglers are told the update is mandatory.

6. **Platform code signing** (Apple notarization, Authenticode) is separate and still needed for Gatekeeper and SmartScreen. The updater does not re-verify it. A natural hardening step is to run `codesign --verify --deep --strict` on the staged `.app` before `apply()`.

7. **Not defended against:** an attacker who can already write to the install directory or to the updater's data directory as the user. That attacker owns the app anyway.

## Manifest

```jsonc
{
  "name": "MyApp",                       // must equal createUpdater({ appName })
  "version": "1.4.0",                    // semver, no leading "v"
  "channel": "stable",                   // must equal createUpdater({ channel }) (default "stable")
  "releasedAt": "2026-10-30T12:00:00.000Z",
  "notes": "Bug fixes",                  // optional
  "minimumVersion": "1.2.0",             // optional: installs < this get info.mandatory = true
  "artifacts": {
    "darwin-arm64": { "url": "MyApp-1.4.0-darwin-arm64.tar.zst", "sha256": "<64 hex>", "size": 51234567, "format": "tar.zst" },
    "windows-x64":  { "url": "https://cdn.example.com/MyApp-1.4.0-windows-x64.tar.zst", "sha256": "…", "size": 1, "format": "tar.zst" }
  },
  "signature": "<base64 Ed25519>"
}
```

- Keys have the form `<os>-<arch>`, where os is `darwin|linux|windows` and arch is `arm64|x64`, plus `appimage-<arch>` for the AppImage of a Linux release (`linux-<arch>` is its app folder). A running copy reads the key of the kind it is, and never another: an AppImage with no `appimage-<arch>` in the manifest has no update. Unknown keys are tolerated, for forward compatibility, as long as they are two words: that's why it isn't `linux-x64-appimage`, which every client would refuse along with the whole manifest.
- A relative `url` resolves against the **configured manifest URL** (not a redirect target), so a release directory can be uploaded as-is.
- `manifestUrl` may contain `{channel}`, for example `https://updates.example.com/myapp/{channel}/update.json`.
- **`minimumVersion` semantics:** "everyone older than this must update". `check()` still returns the update; `info.mandatory` tells the UI not to offer "later". Since every artifact is a full archive, any version can install it, so there is no "too old to update" gating.

### Archive formats

`tar.zst` (recommended) and `tar.gz`. Zip is deliberately not supported: Linux has no built-in unzip, zip drops the symlinks and modes that `.app` frameworks need, and `tar` exists on all three OSes (Windows 10 1803+ ships `tar.exe`).

Archive layout:

| Install | Archive top level | Swap |
|---|---|---|
| macOS `.app` | exactly one `<Name>.app/` (with `Contents/MacOS` and `Contents/Info.plist`) | `<Installed>.app` → `<Installed>.app.kitop-old`; the staged `.app` takes the installed name |
| Linux app folder (a folder with `.kitop-app`, from the `.tar.gz`) | exactly one folder, holding the running executable's name and `.kitop-app` | The folder → `<folder>.kitop-old`; the staged one takes the installed name. Nothing of the old version stays. |
| AppImage (`$APPIMAGE`, when the executable runs from `$APPDIR`) | exactly one executable file | `<file>` hard-linked (copied if it can't be) to `<file>.kitop-old`, then replaced by one rename, under the installed name. |
| Windows / bare Linux or macOS binary | the executable, plus any sibling files (e.g. a native lib) | each entry `X` replaces `<installdir>/X`; previous file kept as `X.kitop-old`. If the archive holds a single file, it replaces the running executable whatever its name (renamed exes). Otherwise an entry named like the running executable is required. A folder never replaces an executable: `layout_invalid`. |

`.kitop-app` is written by the Linux packager and says the whole folder is the app. Without it, an archive made for a folder is refused rather than swapped: an executable copied into `~/.local/bin` must not take its neighbours with it. `$APPIMAGE` alone isn't trusted for the same reason: whatever an AppImage starts (a terminal, an IDE) inherits it, so the executable must also be under `$APPDIR`.

Everything first goes to `<target>.kitop-new`, next to the install. If staging is on another filesystem that move is a copy, and it can fail or take time with the install untouched. What follows is one rename for a file and two for a folder; on Windows, two for each file. What a power cut can still do is in the [docs](https://kitop.beynar.workers.dev/shipping/self-update#install-and-rollback).

### `patches`: delta updates

`patches` lists, per platform, the delta patches that can take an installed older version to this one. It is signed with the rest of the manifest, and the client applies it: when an entry's `from` equals the running version, it downloads the `.sdpatch` (pinned by the entry's `sha256`), rebuilds the new app from the installed copy and falls back to the full archive on any mismatch. The shape and the process are described in [Delta updates](#delta-updates) below.

Clients that predate delta updates ignore the field.

## Client flow

```ts
import { createUpdater } from "kitop/updater";

const updater = createUpdater({
  manifestUrl: "https://updates.example.com/myapp/{channel}/update.json",
  publicKey: "q1r…base64…=",          // or [old, new] during rotation
  currentVersion: APP_VERSION,
  appName: "MyApp",
  channel: "stable",
  quit: () => postMessage({ type: "quit" }), // see "Quitting from the Worker"
});

// 1. First thing at startup.
if (await updater.giveWay({ args: process.argv.slice(2) })) await new Promise(() => {}); // another version opens, this process leaves
if (await updater.rollbackIfNeeded()) {
  await updater.restart();               // the previous version is back on disk; relaunch into it
}

// 2. Once the app is known to be healthy (window shown, server up, …).
await updater.confirm();

// 3. Whenever you want to check.
const info = await updater.check();      // null = up to date / no artifact for this platform
if (info) {
  const staged = await updater.download(info, {
    onProgress: (p) => ui.progress(p.fraction),
    onStep: ({ phase, patch }) => ui.phase(phase),   // "downloading", then "verifying"
    signal,                                          // rejects with the code "aborted"
  });
  await updater.apply(staged, { relaunch: true });  // spawns the helper, then quits the app
}
```

What happens:

1. **`check()`** fetches `update.json`, verifies the signature, then checks name, channel, version (`Bun.semver.order`) and `minimumVersion`. It picks the artifact for `process.platform`/`process.arch`. A version previously rolled back is not offered again.
2. **`download()`** streams the archive to `<dataDir>/staging/<version>/` with progress and an `AbortSignal`. It verifies size and SHA-256, extracts to `payload/`, and validates the layout. `onStep` tells each step as it starts, with the size of what's downloaded. A delta patch comes first when there is one, and `patch` is then true. If it can't be used, the same two steps follow for the full archive. A previously verified archive is reused, and older staged versions are deleted. The default `dataDir` is:
   - macOS: `~/Library/Application Support/<app>/updates`
   - Windows: `%LOCALAPPDATA%\<app>\updates`
   - Linux: `$XDG_DATA_HOME/<app>/updates` (default `~/.local/share`)
3. **`apply()`** locates the install from `process.execPath` (on macOS, the outermost enclosing `.app`; on Linux, `$APPIMAGE` or the app folder) and checks that the install directory is writable. `download()` makes the same check first, so an install that can't be replaced fails before the download. Then it:
   - writes `state.json` with `{phase:"applying"}`;
   - generates `<dataDir>/apply-helper-<version>.sh` (or `.ps1` on Windows) and starts it detached;
   - quits.

   The helper:
   - waits for the app's PID to exit (default timeout 120 s; on timeout it changes nothing and records `failed`);
   - deletes stale `.kitop-old` copies; one that can't be deleted stops the update, with nothing moved;
   - moves each staged file or bundle to `<target>.kitop-new`, and writes `{phase:"applied", from, to, attempts:0}` to `state.json.next`;
   - links or copies each current file to `.kitop-old`;
   - then only renames: a bundle or a folder to `.kitop-old`, each `.kitop-new` to its place, and `state.json.next` to `state.json`;
   - relaunches if asked, deletes itself, and exits.

   If any of it fails, the state included, it restores what it already moved, records `failed`, and relaunches the old version. Output goes to `<dataDir>/helper.log`.
   With `relaunch: { hidden, frontSince }`, the app comes back in the background: on macOS `open -g`, `-j` if it was hidden, and without `-g` if it was in front since `frontSince` and nobody has touched the Mac meanwhile. Only the helper can settle that one: macOS doesn't let an app opened with `-g` come to the front by its own asking.
4. **`giveWay()`**: the app can be opened while the helper is at its files. Whoever creates `state.json.open`, the helper or that launch, is the one that opens the app: never both, never neither. The file holds its pid, then `opened`: if it's killed in between, the other one opens it. A launch then waits for the state to change. As long as the app that quits is there (`waitsFor` in the state) and `state.json.next` isn't, its files are whole: after 5 s it returns `false`, or at once with `single`, where the system's lock sees to it. Call it again once that lock is taken. After that, nothing opens until the helper is done, whichever version's executable is already in place. Then the installed version opens once this process has left, or this launch goes on if it's that version: `false`. `false` too when the helper has stopped: its pid is in `state.json.pid`, and `rollbackIfNeeded()` sees to what it left, in one launch at a time. A launch of the new version right before the helper opens it takes that file too, and the helper doesn't.
5. **`rollbackIfNeeded()`**, at each start of the new version, increments `attempts`, unless the start counted before it is still running (`launch`, its pid): the app was opened twice. When `attempts` reaches `maxAttempts` (default 2) without a `confirm()`, it restores the `.kitop-old` copies, marks the state `rolled-back`, and returns `true`. On Windows it renames the running exe aside instead of deleting it; the leftover `.kitop-bad` copy is removed on a later start. It also recovers from a helper that died mid-swap, when the state is still `applying`. If this is the new version with everything in place, that's an applied update. Once its process is gone, or once the machine has restarted, the helper isn't at it any more. Past the wait timeout plus 60 s, that pid also has to be a helper's still, and not another process's since: the new version does the renames that were left if `state.json.next` says the staged files are whole. Otherwise the previous version's files come back, whole when their backups are there, and the update has failed: `true` then too, if it was the new version that ran. A built app reads the path of its native library after that (`adapter.js`): on Windows it's one of these files.
6. **`confirm()`** on the new version deletes the `.kitop-old` copies, the staging directory, the helper script, `state.json` and `failure.json`. On the previous version, after a failed swap, it deletes the leftovers and `state.json`. It waits for an `apply()` under way, and the other way round, and only deletes what belongs to its own update: the next one keeps its helper, its state and its `failure.json`.

`failure()` returns the last update that failed or was rolled back: `{ version, code, message, date }`. `confirm()` doesn't forget it. It's in its own file, `failure.json`, so the app can show it at any time, until `dismissFailure()` or until that version or a newer one runs. After a `rollback_failed` that version is the one running, so it's told until its next `confirm()`. A dismissed failure doesn't come back, and a rolled-back version is still skipped by `check()`.

`status()` returns the raw state.

### Quitting from the Worker

App code runs in a Bun Worker, and `process.exit()` inside a Bun Worker ends only the Worker, not the app. Pass `quit` so the main thread can close the WebView cleanly and exit. Without it, the updater sends `SIGTERM` to the whole process when running in a Worker (on Windows, `process.kill` terminates the process). The helper waits for the PID either way.

### Limitations and caveats

- **Crash-before-`rollbackIfNeeded()`:** rollback runs inside the new version, so a build that crashes before reaching that call never rolls back. Call it as the very first thing. A stronger design would have the helper relaunch, watch the child for N seconds, and roll back itself.
- **Permissions:** the install directory must be writable by the user. This means `/Applications` for an admin user on macOS, `%LOCALAPPDATA%\Programs\<app>` on Windows (not `Program Files`), and on Linux a user-owned directory: for an app folder, both the folder and its parent, which is where it is renamed. Otherwise `download()` and `apply()` throw `not_writable`. A translocated (quarantined) macOS app is detected and refused. `createUpdater()` doesn't move it: a kitop app can, with `update.moveToApplications`.
- **Uncompiled runs:** `apply()` and `install()` refuse to run under `bun file.ts` unless `installPath` is given; otherwise the updater would "update" the `bun` binary itself. Compiled binaries are detected by `Bun.main` starting with `/$bunfs/` (or `B:/~BUN/` on Windows).
- **macOS relaunch** uses `open -n <App>.app`, so LaunchServices registers the new bundle.
- **Windows:** the helper runs through `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe -ExecutionPolicy Bypass -WindowStyle Hidden -File …`, started by a short-lived PowerShell's `Start-Process`: spawned detached, PowerShell exits at once without running anything, and without that the helper would die with the app. It retries moves for about 10 s, because AV scanners and WebView2 child processes can briefly lock files. Archives are extracted with `%SystemRoot%\System32\tar.exe`, never a `tar` from `PATH`: Git/MSYS GNU tar treats `C:\…` as `host:path`.

### Moving to Applications

`applications.ts` runs from `main.ts`, on macOS, with `update: { moveToApplications: true }`. It comes before `rollbackIfNeeded()`, so a launch that only leads to another doesn't count as one, and before the server, so leaving isn't taken for a crash. It uses `restart()` to open the other copy once this process has exited. What it does in each case is in the [docs](https://kitop.beynar.workers.dev/shipping/self-update#opened-from-its-dmg). What isn't obvious from there:

- **`ditto --noqtn` keeps the quarantine attribute** (seen on macOS 26), and a quarantined copy would be run translocated again. `xattr -drs` removes it. Without `-s`, it would also remove it from what the app's links point to.
- **The copy is made in a folder from `mkdtemp`**, next to the destination: only this user can enter it, so what `codesign` checked is what goes in place. `renamex_np` then swaps it with the app that was there, or refuses if something appeared where there was nothing. Neither follows a link. What the swap gives back is checked before it's deleted: anything but the app and version it was meant to replace, and closed, is swapped back. The two exist on APFS and not on every network disk, where the app stays put.
- **Whether the other copy is open** comes from the path the kernel has for each process. `ps` only has the name a process was started with. `<app> --mcp`, which an agent's client keeps running, isn't the app being open.
- **One launch at a time**: the whole decision and the move hold a lock on the app's data folder (`O_EXLOCK`). It's the kernel's, so it goes with a process that dies.
- **`.move-to-applications`**, in the app's data folder, is written when the app leaves and deleted once it runs from a place where it can stay. That's how it knows it's going round in circles.

### Test and override options

`createUpdater({ installPath, platform, arch, dataDir, relaunchCommand, waitTimeoutSec, maxAttempts, fetch })` and `apply(staged, { quit: false, waitForPid, dryRun })` let tests run the real helper against fake installs in temp dirs. With `dryRun: true`, `apply()` only writes the script and returns the command it would run.

## Publishing

```sh
# once: create the signing key; embed the printed public key in the app
bun packages/shell/scripts/updater-cli.ts keygen --out updater.key      # writes updater.key (0600) + updater.key.pub

# per release, per platform: archive the build output
bun packages/shell/scripts/updater-cli.ts pack dist/MyApp.app --out release/MyApp-1.4.0-darwin-arm64.tar.zst
bun packages/shell/scripts/updater-cli.ts pack dist/myapp.exe dist/webview.dll --out release/MyApp-1.4.0-windows-x64.tar.zst

# write + sign the manifest (computes sha256 and size)
bun packages/shell/scripts/updater-cli.ts make-manifest \
  --name MyApp --version 1.4.0 --channel stable \
  --artifact darwin-arm64=release/MyApp-1.4.0-darwin-arm64.tar.zst \
  --artifact windows-x64=release/MyApp-1.4.0-windows-x64.tar.zst \
  --notes-file CHANGELOG-1.4.0.md --key-env UPDATER_PRIVATE_KEY \
  --out release/update.json                 # add --base-url https://cdn… for absolute URLs

# sanity check, then upload release/ to <host>/myapp/stable/ (upload update.json LAST)
bun packages/shell/scripts/updater-cli.ts verify release/update.json --public-key "$(cat updater.key.pub)"
```

- Upload the archives first and `update.json` last, so clients never see a manifest that points to missing files.
- Give `update.json` a short cache TTL. Archives are immutable (versioned names), so they can be cached forever.
- After editing a manifest by hand, re-sign it with `sign release/update.json --key updater.key`.
- macOS: sign and notarize `MyApp.app` **before** `pack`. The `pack` command sets `COPYFILE_DISABLE=1` so no `._*` AppleDouble files end up in the archive.


## Delta updates

`vite build` with `update` configured looks for the previous release in
`release/<version>/`, extracts it, and writes
`<App>-<new>-<platform>.from-<previous>.sdpatch` next to the full archive. The
signed manifest lists it:

```json
"patches": { "darwin-arm64": [{ "from": "0.1.0", "url": "0.2.0/App-0.2.0-darwin-arm64.from-0.1.0.sdpatch", "sha256": "…", "size": 14135 }] }
```

The patch is a zstd container of per-file operations (`same` / rsync-style
`delta` against the installed file / `new`), with the size and sha256 of every
resulting file (`delta.ts`). A client whose version matches `from` downloads the
patch (sha256-pinned by the signed manifest), rebuilds the new `.app` from its
installed copy, verifies every file, then applies it like a full update. Any
mismatch — a modified install, a bad patch — falls back to the full archive.
The same goes for a Linux app folder (`linux-<arch>`). An AppImage has no patches.
Measured on the example app: a one-line change is a 14 KB patch against a 39 MB
archive; creating it takes ~0.2 s, applying it ~60 ms.
