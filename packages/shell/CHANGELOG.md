# Changelog

Every release of `kitop`. The [versioning policy](https://kitop.beynar.workers.dev/reference/versioning) says what each kind of release may change.

## 0.1.19

- Pages follow the line between two panes at every frame where they had to wait, with `<WindowTabs split retain>`: a page made of `@container` containers takes much less time to resize: 1.3 ms of styles and layout a frame instead of 6.3, on one of 800 elements with 56 of them. WebKit computes the style of everything in a container again at each pixel; kitop answers the rules itself meanwhile, and only an answer that changes costs something.
- The same goes when the room of the panes changes: the window resized, a sidebar next to them dragged or folded. Every page was laid out at every frame there, whatever it took.
- `resize` says what a page still too slow to follow shows until the movement rests: its edge fading into its background (`'fade'`, the default), blurred (`'blur'`), plain as before (`'clip'`), or following all the same (`'live'`). A page on the right keeps what it shows in place, where it slid with the line. See [While a pane is resized](https://kitop.beynar.workers.dev/ui/tabs#while-a-pane-is-resized).

## 0.1.18

- A link dragged onto the tabs opens there, with `<WindowTabs>`: on a bar, in a new tab where the line is; with `split` and `retain`, on a side of a pane or an edge of the window in a new pane, on the middle of a pane in a new tab, in front. It never takes the place of an open page. What takes links in your pages (a folder, a list to reorder, a text field) keeps them, and a link already draggable with Pragmatic drag and drop goes to the tabs too. See [Drag a link to the tabs](https://kitop.beynar.workers.dev/ui/tabs#drag-a-link-to-the-tabs).
- `dragLinks` says which links, and what they open. By default, those ⌘-click opens in a tab. `dragLinks={false}` turns it off.
- `api.open(path, { at })` opens a tab where a drop lands: a place in a bar, the middle of a pane, a side of it or of all the panes.
- Fixed: when a prop of `<WindowTabs>` changed while the app was running, the tabs went back to the ones last saved. A tab opened or closed just before was undone.
- Fixed, on Linux: a link dragged from another page and let go on a tab in its own web view loaded in place of that tab's page. It's refused now, on every page with `<WindowTabs>`, unless the page takes it.

## 0.1.17

- An app can keep itself up to date without anyone noticing: `update.download()` prepares a version while the app goes on, and `host.update.install({ relaunch: 'background' })` installs it. The app comes back behind the others, without the keyboard, on the page it had left, and every window is where it was: same place, same size, same order, minimized, hidden or on another desktop if it was. It refuses with `busy` when something would be lost: a page that isn't saved, a job, a download, a call, a dialog. See [Without interrupting](https://kitop.beynar.workers.dev/shipping/self-update#without-interrupting).
- `update.installOnQuit: true` in `desktop.config.ts` installs the version that's ready when the user quits. The app stays closed, and the next launch is the new version, even one made at once, while the files are being replaced.
- `host.update.staged` is the version that's ready, across launches too, and `host.update.install()` installs it. `progress.quiet` says that nobody is waiting for a download or an install.
- Fix quitting with something unsaved: ⌘Q, Quit, or closing the last window lost it without a word, on macOS, Linux and Windows, where a browser asks. The app now asks, from the same `beforeunload` or SvelteKit `beforeNavigate`. An app with a guard of its own, `host.app.onQuitRequested()`, isn't changed. See [Cancellable quit](https://kitop.beynar.workers.dev/host/app/app#cancellable-quit).
- Fix a quit that went on by itself after 10 seconds while the user was reading the guard's question. A dialog of the system has no deadline any more, and `request.hold()` says the same of a question you draw.
- `host.app.hasUnsavedChanges()` says whether a page has something that isn't saved, in any window, tab or popover.
- Fix an app opened while an update replaced its files: it could run with some of the old ones and some of the new ones. It waits for them, and the new version opens.
- Fix an update put back to the previous version though it ran well, when the app was opened twice in its first seconds, on Linux and Windows.
- Windows: fix a terminal window that appeared for an instant, and took the keyboard, each time an app started and each time an update was downloaded.

## 0.1.16

- `<WindowTabs restore={{ key }}>` says whose the saved tabs are, a user's id for example. Those saved under another key aren't restored: they are deleted, and the window stays on the page it's at. `windows: true` beside it does what `restore="windows"` does. See [Whose tabs they are](https://kitop.beynar.workers.dev/ui/tabs#whose-tabs-they-are).
- `forgetTabs()`, from `kitop/server`, deletes the saved tabs of every window, for a user who signs out. The page that still has them doesn't save them again, not even as it closes, and the next launch opens on `/`, without the other windows that were open.
- Fix `<WindowTabs restore>` for a window loaded at another address than the one it left: that page is in front, in its tab if it has one, else in a new one. The window went back to the tab it had left.
- Fix `<WindowTabs restore>` for a tab opened before the saved ones are back, for a link that launched the app for example. It was lost.
- `<WindowTabs>` saves its tabs from the first launch. It waited for one of them to change, so a user who had only signed in found `/` at the next launch.
- With `retain={{ history: 'tab' }}`, a window loaded at another address keeps the history of each tab.

## 0.1.15

- Dragging the line between two panes stays smooth with heavy pages, with `<WindowTabs split retain>`. A page that takes longer to lay out than a frame has keeps its size while the line moves, and takes the new one when the pointer rests or lets go. The others follow their pane at every frame, as before. kitop measures which are which. See [With `split`](https://kitop.beynar.workers.dev/ui/tabs#with-split).
- Fix the same drag for a page with a component given a CSS property (`<Icon --color="red" />`): kitop took the `<svelte-css-wrapper>` Svelte puts around it for a custom element, and the whole page's style was computed again at every frame.

## 0.1.14

- Fix ⌘W with `<WindowTabs>`: with macOS's default menu, or a `close` item on `CmdOrCtrl+W` of your own, it could close the whole window instead of the tab. It closes the tab, and ⇧⌘W the window. In a window without tabs, ⌘W still closes it. The same on Linux and Windows, with Ctrl.
- ⌘R reloads a window that has no tabs again, while another window of the app has some.
- Fix the **Tab** menu on macOS: Split Right, Split Down, Next Pane, Previous Pane, Focus Tab Bar and the items of Select Tab are in the app's language, as the others are.

## 0.1.13

- `<WindowTabs>`: ⌘R (Ctrl+R on Linux and Windows), **Reload Tab** in the Tab menu, `api.reload(id?)` and `useTab().reload()` reload one tab. The others don't move, nor do your layout and the history. With `retain`, the page on screen stays until the new one is ready, without a skeleton, and it comes back where it was scrolled. Its `load`s and its remote queries are read again. ⌘R reloaded the whole window before: View > Reload still does, without a shortcut. See [Reload a tab](https://kitop.beynar.workers.dev/ui/tabs#reload-a-tab).
- With `retain`, a page that has something to lose keeps the user from reloading it by mistake, as in a browser: they are asked when it cancels a `beforeNavigate` of type `leave`, or a `beforeunload`. `confirmReload` asks your way.
- Fix `retain`: a remote query answered with a redirect moves the tab whose page reads it. It moved the one in focus, whichever it was.
- Fix `retain`: a link to a page that redirects to a `keepAlive` route opens that route's tab, and the tab it was in stops loading: its `navigating` stayed set, and its page's `beforeNavigate` was no longer called.

## 0.1.12

- Fix spelling on macOS: misspelled words are underlined while the user types. Since 0.1.10 nothing was, though **Check Spelling While Typing** was checked in the menu: WebKit had read the setting before kitop turned it on. The menu's check now says what WebKit does.

## 0.1.11

- Fix `retain`: in a new tab, a `skeleton.svelte` reads your layouts' data in `page.data`, a language or a session for example. It was empty until the page came. It's the same when a page let go by `max` loads again.

## 0.1.10

- A page's element can take the whole screen: `element.requestFullscreen()`, a video's own button included. It works in a window's page and in a `host.view`, over the app's other views. Escape ends it, and the window comes back as it was. The call was refused before, or the element only filled its view. macOS needs 13 or newer. See [Full screen](https://kitop.beynar.workers.dev/ui/web-view#full-screen).
- Spelling is checked while the user types. macOS has the **Spelling and Grammar** submenu at the end of its Edit menu, and keeps the user's choice; an `editMenu` role has it too, and `spellingMenu` puts it where you like. Linux uses the machine's hunspell dictionaries. Turn it off for a field with `spellcheck="false"`. See [Spelling](https://kitop.beynar.workers.dev/ui/web-view#spelling).
- Windows: a right-click in a field shows Cut, Copy, Paste and spelling suggestions, as on macOS and Linux. No menu came before. `setContextMenu({ mode: 'none', editMenu: false })` removes them.
- macOS and Linux: when a page stops answering, the user is asked whether to wait or reload it, as on Windows. Nothing happened before. The server gets `webcontent-unresponsive` there too, and after `host.webview.setRecovery('manual')` nothing is asked. See [A page that stops answering](https://kitop.beynar.workers.dev/ui/web-view#a-page-that-stops-answering).
- `host.windows.create({ label, restore: true })`: a window still open when the app quits opens again at the next launch, where it was and on its page. See [Windows that open again](https://kitop.beynar.workers.dev/ui/windows#windows-that-open-again).
- `<WindowTabs restore="windows">` does it for the windows tabs were dragged to, with their tabs. See [Restore the windows too](https://kitop.beynar.workers.dev/ui/tabs#restore-the-windows-too).
- `pinchZoom: true`, for a window or a view, and `host.webview.setPinchZoom()`: the user zooms into the page with a pinch on the trackpad. It's off by default on macOS, as before, and Windows can now turn it off.
- `host.windowState.restore()` no longer puts a window on a monitor that's gone: it goes to the nearest screen.
- Fix `host.windowState.restore()` for a window with a title bar: it grew by the height of that bar at each launch.
- Fix `<WindowTabs restore>`: a tab opened, moved or closed just before the app quits is there at the next launch. The last change could be lost.
- Fix `<WindowTabs restore>` when the saved tabs can't be read: they are left as they are, with a warning. They were replaced.
- Fix `host.window.close()` on the last window, on Windows and Linux: the app's quit guards are asked with its page still there, as on macOS. A guard that cancels keeps the window. It closed first.
- Fix `host.window.close()` from server code on the last window, on macOS: the app froze.
- Windows: an update cut short that goes back to the previous version waits for a file an antivirus holds. The app could fail to start that time.
- Linux and Windows: `focus: false` shows a new window without taking the keyboard, as on macOS. It was ignored.

## 0.1.9

- `<WindowTabs retain={{ history: 'tab' }}>` gives each tab its own history. Back and Forward stay in the tab, where they could go to another one. `api.back()`, `api.forward()`, `api.canGoBack()` and `api.canGoForward()` drive it from your buttons, for any tab. `useTab()` has them for the page's own tab, and `history.back()` in a page stays in its tab. Without the option, the tabs share one history, as before. See [Back and forward in each tab](https://kitop.beynar.workers.dev/ui/tabs#back-and-forward-in-each-tab).
- macOS, with that option: two fingers sideways go back or forward in the pane under the pointer. A bubble grows with the gesture, your CSS styles it and places it (at the pointer, if you like), and the `swipe` snippet draws your own. What scrolls sideways under the pointer keeps scrolling. See [the swipe](https://kitop.beynar.workers.dev/ui/tabs#the-swipe).
- macOS and Windows, with that option: a mouse's Back and Forward buttons go back or forward in the pane under the pointer.
- Fix `retain` when Back is pressed again while a page loads, onto another entry of that page: its address was there, with the page before still on screen.
- Fix `retain` with a page let go beyond `max` while it was at a shallow entry with an address of its own: it comes back as it was. It loaded the page of that address instead.
- Fix `retain` when a page replaces a shallow entry (`goto(…, { replace: true })`): Back shows the page before again. Its address was there, with the new page still on screen.
- Fix `retain` when another navigation begins while `onNavigate` is at work, or while `reroute` is: the last one asked stays on screen. A page gone past before it came keeps where it was scrolled.
- The `viewHistory` event, and `host.view.onHistory()`, say when a view can go back or forward. See [events](https://kitop.beynar.workers.dev/host/windows/view#events).

## 0.1.8

- Fix a build with `aot` that stopped with `TS18068` when the app's `tsconfig.json` has `contentMappers`.
- Fix a signed build with `sign.provisioningProfile` on macOS 15, which stopped with a `ShellError` from `plutil`. It worked on macOS 26. When a profile can't be read, the error says why.
- macOS: a whole download that waits on a disk can still resume after a `resume()` without that disk. It says that the file isn't found, and moves it once its disk is back. It used to forget the file.
- macOS: a download paused by 0.1.6, resumed, then cut off when the app quit can resume again. It took its own partial file for another one, and refused.
- macOS: when a download paused by 0.1.6 resumes, a partial file that has more than its checkpoint is kept under the next number. It was replaced, with what the user could have changed in it.
- macOS: a download without an explicit path doesn't take one that a paused download would replace once it resumes.
- Linux: a download paused by 0.1.6 at a path you chose keeps that name when another file took it meanwhile, with the next number. It took the name the server gives. It still does when the path you chose only adds a number to that name, as `report (2).pdf` does.

## 0.1.7

- macOS: a download arrives in `~/Downloads`, `~/Desktop` or `~/Documents` without a question to the user, and even if they refused the app that folder. macOS used to ask at the first download, and after a refusal every one ended `interrupted`. WebKit now writes in the app's own folder, and the app moves the file once it's whole. Your app can still read, replace and delete it. See [Where the file is meanwhile](https://kitop.beynar.workers.dev/host/web/downloads#where-the-file-is-meanwhile).
- macOS: nothing is at a download's `path` until the file is whole. A half-written file used to be there, and stayed after a failure. A paused download no longer leaves files in the user's folder either: the app keeps them, for 30 days. For a destination on another disk, they are beside it under a hidden name. What 0.1.6 had paused can still resume.
- macOS: a file replaced by a download (`{ path }`) stays until the new one is whole. It was deleted at the start, and lost if the download failed or was canceled.
- macOS: when another file takes a download's name before its end, even during a pause, the download takes the next number, and `downloadFinished` has that `path`. A name too long for the number is shortened.
- macOS: a whole file that can't be moved to its place isn't thrown away. The download is `interrupted` with `canResume`, and `resume()` moves it without downloading it again.
- macOS: a download the server answers with a status of 400 or more ends `interrupted`, as on Linux. The error page was saved as the file.
- Linux: a download that resumes no longer replaces a file that took its name during the pause, unless its path was asked for. It takes the next number.
- Windows: a download whose server closes the connection before the end becomes `interrupted`, about 20 seconds later. WebView2 says nothing then, and it stayed `downloading` for ever.
- A failed download says why with a stable code: `errorCode` is `http`, `network`, `file` or `unknown`, in its record and in `downloadFailed`. The text of `error` can change. See [the codes](https://kitop.beynar.workers.dev/host/web/downloads#downloadrecord).
- macOS: `host.permissions.openSettings()` takes `desktopFolder`, `documentsFolder` and `downloadsFolder`, and `host.system.openSettings()` takes `privacy-filesAndFolders`. Both open Files & Folders.
- The type of `showOpenDialog()` has `defaultPath` and `title`, which already worked on every platform.
- `kitop create --help` says what the command takes. It created a project in a folder named `--help`, and `kitop init --help` changed the project it was run in.
- The documentation has [a bar that opens the app from any browser](https://kitop.beynar.workers.dev/host/app/deep-link#open-in-the-app-from-any-browser), for those that show nothing for a Universal Link.

## 0.1.6

- `downloadAndInstall({ onProgress, signal })` says how far an update is, and can be canceled, from a page or from server code. The phases are `downloading`, `verifying` and `installing`. With a delta patch, `total` is the patch's size. If the patch can't be used, the download starts again with the full archive. See [Progress](https://kitop.beynar.workers.dev/host/app/update#progress).
- `host.update.progress` follows the install in every window, wherever it was started, and `host.update.onProgress()` does it in server code. `host.update.installError` says why it stopped.
- There is one install for the whole app. A second `downloadAndInstall()` joins the one under way. It used to start another next to it, in the same folder. A page that closes or reloads doesn't stop it.
- `host.update.failure` says that the last update failed or was rolled back: the version, a stable code and a message. Until now the previous version came back without a word. It stays until `host.update.dismissFailure()`, or until that version or a newer one runs. When there was no previous version to put back (`rollback_failed`), the one that still runs says it, until it has started well. `check()` offers the same versions as before. `host.update.status()` reads it in server code. See [Failed and rolled-back updates](https://kitop.beynar.workers.dev/host/app/update#failed-and-rolled-back-updates).
- `downloadAndInstall()` from a page no longer waits on one request for the whole download. A request that stays without an answer that long can be dropped by the web view, and the call would then reject while the install goes on.
- Fix an update tried again just after a failed one: 5 seconds after the page was shown, its download was deleted.
- Fix an update installed just after another one, in the first seconds of the new version: confirming that version could delete the next one's helper and state, and the app might not come back.
- A power cut during an update has less to damage. The new version is put next to the installed one first, on macOS and Windows as on Linux, and only renames are left. A bare executable is replaced by one rename, so it's never missing. When an app is several files, as on Windows, the next start does the renames that were left, or puts the whole previous version back. It could be left without its `shell.dll`, and never start again. A `.app` is two renames in a row: see [what's left uncovered](https://kitop.beynar.workers.dev/shipping/self-update#install-and-rollback).
- The updater keeps the previous version as `<name>.kitop-old`, no longer `<name>.old`. It deletes what's at that place before an update: that could be a copy someone had made by hand.
- When the result of an update can't be written down, on a full disk for example, the previous version comes back. The new one used to start with nothing to roll it back if it failed. On Windows, no version started at all.
- The type of `NativeApiError.code` has the codes of `host.update`, so `error.code === 'aborted'` type-checks.
- `check()` from a page under `vite dev` rejects with `unavailable`, as documented. It rejected with a JSON parse error.
- `createUpdater()` from `kitop/updater`: `failure()` and `dismissFailure()`, and `onStep` in the options of `download()`. A `signal` now also stops what follows the download, and an aborted patch no longer falls back on the full archive.
- macOS: an app opened from its `.dmg`, or run by macOS at an App Translocation address, can get to a place where it can update itself. Set `update: { moveToApplications: true }`. At launch, before any window, it copies itself to `/Applications`, else `~/Applications`, and opens again from there. The link or document it was opened with goes with it. An app that can be updated where it is never moves. Off by default. See [Opened from its .dmg](https://kitop.beynar.workers.dev/shipping/self-update#opened-from-its-dmg).
- Dragging the line between two panes is smoother with `<WindowTabs split retain>`. WebKit computes the style of a whole page again each time the size container it's in changes width. The `kitop-pane` container now keeps its width during the drag until something in the page would see the difference: a `@container` rule that starts or stops applying, or a `cqw` unit. The page itself follows its pane at every frame, and nothing changes in what you write.
- The panes are resized once per frame, from where the pointer is then, however many times it moved. This is also true without `retain`.
- Fix the line between two panes ending short of where it was let go, at the last move before it.
- macOS: fix links of the app's `schemes`, which never reached it. `open my-app://…` started the app or brought it to the front, and `openUrls` was never sent. This includes `host.oauth` with a scheme as its `redirect`. Opened documents weren't affected.
- No link is lost any more, on every platform. `openUrls` came while the page was loading, before `onMount`, or in a page about to leave. A link now waits until something listens, however late, and goes to the next page if this one leaves first, for example to sign in. `host.deepLink.urls` has it too. See [Which page gets a link](https://kitop.beynar.workers.dev/host/app/deep-link#which-page-gets-a-link).
- With several windows, a link goes to one page, the main window's. Every window used to get it, and so did every tab in a web view of its own: each could follow it. That window comes to the front, even hidden or minimized. Server code still gets every link, now even before the first page.
- The link that ends a `host.oauth` sign-in with a scheme as its `redirect` only goes to the page or the server code that started it, and brings the window to the front. `openUrls` listeners used to get it too, with its code, and so did `secondInstance` ones on Linux and Windows. Once the sign-in is over, nobody gets it. The redirect's `path` can't have a query or a fragment any more: `authorize()` rejects with `invalid_request`.
- `host.deepLink.getInitialUrls()` says what started the app, in any page and at any time.
- Linux and Windows: a link or a document opened while the app is still starting, or just as it quits, is no longer lost. When a quit is being decided, it waits: the app that stays opens it, or else it starts the app again. A file whose name isn't UTF-8 no longer stops the launch it's in from being passed on (Linux). A link can't pass for an entry of the jump list any more (Windows).
- Linux and Windows: a page whose process dies while it has to answer a quit counts as a cancel, as on macOS. The app used to quit 10 seconds later.
- `<WindowTabs retain>` works with SvelteKit 3.7. That release rewrote `enhance` from `$app/forms`, and kitop turned `retain` off with it: the build said so, and the tabs loaded their page again. `{@attach enhance()}`, new in 3.7, goes to its tab as `use:enhance` does.
- Fix a form of a tab closed before its answer, with `<WindowTabs retain>`: a redirect moved the tab in front, and an error replaced that tab's page. The answer now does nothing. The same goes for a page let go beyond `max`, and for its `goto()`.
- macOS 15: a navigation answered with 204 or 205, which have no content, keeps the page on screen, as in browsers. It used to be replaced by an empty one.
- macOS: a page that starts a download with a link, or stays for any other reason after a navigation began, keeps its `onQuitRequested` guards. The app then quit without asking it, and its unsaved work was lost. `host.sessions.cookies.onChanged` went quiet in the same way, on macOS and Windows.
- A page the web view kept and shows again with Back is asked before a quit again, and hears of cookie changes, on every platform.
- macOS: Universal Links. With `universalLinks: ['app.example.com']`, an `https` link of your website can open the app, and arrives as `openUrls`. It needs a signed build with an Associated Domains profile, and a file on the domain. A link opened from another app goes straight to yours; inside a browser, the browser decides. See [Universal Links](https://kitop.beynar.workers.dev/host/app/deep-link#universal-links).
- macOS: the build stops, and says why, when `sign.provisioningProfile` has expired, is for another app or doesn't go with the signing certificate. macOS refused to open such an app, with nothing on screen. It also stops when `push.apns.environment` isn't the profile's, or when `sign.entitlements` has Associated Domains or push notifications and the profile doesn't. A build signed ad hoc goes without the entitlements that need a profile, for the same reason.

## 0.1.5

- A navigation that stays on the same page no longer shows its route skeleton. When only the query or the hash changes (a filter, a tab, a refresh), the page stays on screen while its `load` runs again, instead of flashing and losing its focus, its open menu and its scroll. Use `navigating` to say it's loading: see [The page you're already on](https://kitop.beynar.workers.dev/ui/skeletons#the-page-youre-already-on). A change of route or params, and another tab, show the skeleton as before.
- Fix an app that never shows its page when its identifier gives it port 10080, which web engines refuse to load. It takes the next port of its list. Every other app keeps the port it has, and what it stores with it.
- `launch({ dev: true })` from `kitop/test` starts `vite dev` on a free port. It drew one that could be taken, or refused by the web view (6000, 6667): the test then waited on an empty window until its timeout.

## 0.1.4

- Fix pages losing part of their CSS with `<WindowTabs retain>`. The stylesheet of a component imported on demand, or compiled with `css: 'injected'`, was turned off for every tab once the first tab to use it was hidden or closed. A stylesheet that code adds to `<head>` now stays in effect for the window. Only what a page writes in its `<svelte:head>` goes with its tab.
- With `retain`, what a closed page leaves in `<body>` is shown again and keeps its ids, instead of staying hidden for the rest of the session. An element inserted at the top of `<body>` with `insertBefore()` no longer hides the whole app when its tab does.
- macOS: `secureStorage.deletePassword` deletes a secret stored by an earlier version of the app. After an update it rejected with `internal` (OSStatus -25244) and left the secret in the keychain. An entry the app can't read, another app's, is never deleted: the call rejects with `denied`.

## 0.1.3

- `<WindowTabs retain>` keeps each tab's page in the window's own web view. Back on a tab, no `load` runs and nothing is mounted again: same elements, `$state`, typed text and scroll. `retain={{ max: 10 }}` limits how many pages are kept. Without it, tabs, `keepAlive` and `split` work as before. See [Keep the pages](https://kitop.beynar.workers.dev/ui/tabs#keep-the-pages).
- With `split` too, the panes show these pages in the `content` of one layout, mounted once: the sidebar keeps the window's full height, its menus and dialogs go over every pane, and pages read its contexts. A tab moved to another pane keeps its elements. Each pane is a size container named `kitop-pane`.
- With `retain`, `page`, `navigating` and `goto()` in a `.svelte` file are those of the tab the component is in, with no change to your code. New in `kitop/tabs`: `useTab()` says whether a page is `shown` and `focused`, and `currentTab()` gives your modules the tab to navigate after an `await`.
- `retain` is made from SvelteKit's client when your app builds. With a SvelteKit it doesn't recognize, the build says so and tabs load their page again. Tested with SvelteKit 3.1.0, 3.1.1 and 3.5.3, and Svelte 5.57.2, 5.57.3 and 5.63.0.

## 0.1.2

- Windows: `view.getInfo` and `webview.getInfo` now track real WebView2 document navigations through setup, redirects, replacement, cancellation and failure instead of reporting controller readiness or `false`. Slow tab loads in `<WindowTabs>` keep their skeleton visible past the three-second fallback.
- Windows: embedded views (`host.view`, `<WindowTabs>`) and route dialogs (`host.dialog.sheet`) now send `X-Desktop-View` on top-level app-origin document requests via `WebResourceRequested` and strip it on subframes or redirects to other origins, so embedded panes render as views before hydration without leaking the header off-origin.

## 0.1.1

- Set `splash: true` in `desktop.config.ts` to show the app icon in the main window during a slow launch on macOS, Linux and Windows. The native layer adds no web view. Configure an image, width, light and dark backgrounds, delay and fade duration with `splash: { … }`.
- Add `src/routes/skeleton.svelte` once for all slow navigations on the web and desktop. The closest `skeleton.svelte` in the destination folder or its parents wins. `WindowTabs` also shows it while a new tab's web view loads, including in split panes. The Vite plugin accepts `skeletons: { delay, minDuration }` or `skeletons: false`. Import the destination type `SkeletonProps` from `kitop/navigation`.
- Includes the fixes for SvelteKit source maps and the starter from `0.1.1-next.0`.

## 0.1.1-next.0

- `kitop create` now reads the counter with `$derived(await getClicks())`. New projects build without Svelte's `const_tag_deprecated` warning.
- The Vite plugin now maps its edits to SvelteKit's client and server back to the original files, for both desktop and website builds. This fixes Vite's `SOURCEMAP_BROKEN` warning.

## 0.1.0

The first npm release. Install `kitop` and import its subpaths directly, for example `kitop/vite`, `kitop/config` and `kitop/test`. Run `bunx kitop create my-app` to start a project. The platform components now export their TypeScript declarations.

### Breaking

The updater refuses a manifest, archive or patch that isn't on `https`. `http` still works on a loopback address.

Pages can't call native operations until you say so: without `bridge.allow`, the list is empty rather than everything. A refused call rejects with `denied`, and the console names the rule to add. `bridge: { allow: ['*'] }` brings back the old behavior. Server code isn't affected.

`desktop()` no longer wraps SvelteKit's plugin: it goes next to it, `plugins: [sveltekit({ … }), desktop()]`, and SvelteKit's options stay in `sveltekit()`. A desktop-only app writes `desktop({ website: false })`, and what was the second argument of `desktop()` is now its only one.

These were made before there was a version to bump. They're listed for anyone who followed the repository.

**The project is now kitop.**

| Before | After |
| --- | --- |
| `@svelte-desktop/shell` | `kitop` |
| the `svelte-desktop` command | `kitop` |
| `SVELTE_DESKTOP_*` variables | `KITOP_*` |
| the Python package `svelte_desktop` | `kitop` |
| example identifiers | `dev.kitop.*` |

The native headers are `kitop.h` for the C ABI, `KitopObjC.h` and `KitopObjC.m` for Objective-C. The Windows toast activator CLSID is derived from the name, so it changes.

**Tabs.** `<WindowTabs>` is the one component, configured by its props and drawn with snippets: the window's tabs, which are your SvelteKit routes. Tabs inside a page are plain Svelte.

- `new Tabs({…})`, `<Tabs>`, `<TabPanels>`, `persist`, and `TabGroup`'s `primary`, `route` and `id` options are gone.
- `TabBar` and `TabContent` are internal.
- A tab is any object with an `id`, and your own fields: no more `data` wrapper.
- `newTab` replaces `create`. `initial` and `onLastClose` are gone.
- A control inside a tab no longer activates the tab.

**`host.store`** keeps each app's own file in its data folder, not one file shared by every app in the OS's app-data root. Nothing is migrated: an app that used it starts empty, and the old file stays where it was.

**Mobile is gone.** iOS can't run Bun, so the app's own server can't run there. The last version with mobile is tagged `mobile-last`.

- Removed config keys: `ios`, `build.androidArch`, `build.aab`, `sign.ios`, `sign.android`, `push.fcm`, `push.unifiedPush`, `notifications.channels`.
- Removed: FCM in `createPush`, the notification channel API and Android-only options (`channel`, `summary`, `color`, `visibility`), `launch({ android | ios })`, iOS and Android icon outputs.
- Kept: APNs on macOS, Web Push, the self-hosted push server.

**Built apps.**

- The app's server keeps its port across launches, derived from its identifier, so web views keep `localStorage` and IndexedDB. Changing an app's `identifier` changes its port, and so its stored data.
- A build signed to be distributed has no test channel. `KITOP_TEST_BUILD=1` keeps it.
- Packaged apps ignore `KITOP_LIB`, `KITOP_ADDONS` and `KITOP_SIDECAR_*`.
- The macOS hardened runtime no longer allows `DYLD` variables.

**The command.** `kitop doctor` exits with status 1 when a check fails. It used to exit 0 whatever it found, so a script that ran it for the report now has to accept that.

### Added
- Bun 1.5 supports host builds with `build.aot: true` or `KITOP_AOT=1` on macOS, Linux and Windows. With trimming enabled, kitop scans the server bundle, removes unused Bun features and disables runtime code generation from strings. `build.trim` accepts `{ allow, remove, locales }`. A macOS app omits the JIT entitlements when every slice was compiled ahead of time. `kitop doctor` checks the selected compiler's flags.
- macOS: `displayFrameRate: true` on a window (`desktop.config.ts` or `windows.create`), a popover or a view, and `host.webview.setDisplayFrameRate()`, render a page at the display's refresh rate, 120 Hz on ProMotion, instead of near 60 fps.
- macOS: `DisplayInfo.notch`, the notch's rectangle at the top of a built-in display (`null` without one, and on Linux and Windows), and window levels over the menu bar: `setAlwaysOnTop(enabled, windowId, level)` and `alwaysOnTop: 'statusBar'` on `windows.create`, with `floating`, `statusBar`, `popUpMenu` and `screenSaver`. Levels over the menu bar also show over full-screen apps. Together they let a view grow out of the notch.
- macOS: anchors keep a window at a place: `anchor` on `windows.create` and `host.window.setAnchor()`, to the notch, a position on a display, the cursor, the tray item or another window (beside it, inside it, or by an element of its page). The window is placed again when the displays change, when it resizes, when its target moves and when it shows; a drag, `setPosition`, `setBounds`, `center` and `positionTo` let it go. `WindowInfo.anchor` has the anchor in effect.
- macOS: `hasShadow`, `ignoresMouseEvents` and `visibleOnAllWorkspaces` on `windows.create`, instead of calling their setters once the window is made.
- macOS: a `style: 'panel'` popover comes in and goes out animated, its material and shadow included. It fades in by default. `animate: { show, hide }` describes each way: duration, delay, a named or cubic-bezier curve or a spring, and the opacity, scale, origin and offset at its far end. A show during a hide turns back from where the panel is. `show`, `hide` and `toggle` take `animate` for one time, `PopoverInfo.animating` says when one runs, and `reducedMotion` says what's left of it when the system reduces motion.
- Every build writes `THIRD_PARTY_NOTICES.txt` into what it ships: the licenses of Bun, kitop, the native shell's libraries and every npm package with code in the app, read from each package at build time.
- `kitop init` writes `bridge: { allow: [] }`, with what `host.store`, `host.windowState` and the rest need, and `notifications.*` when the pages use the web's `Notification` API.
- `kitop doctor` checks that the project's own `sveltekit()` shows the options kitop reads (`api.options`).
- Windows and Linux: `window.setParent`, `getParent`, `getChildren` and the `parentId` option, as owned and transient windows.
- Windows and Linux: `window.setAspectRatio`, `getAspectRatio`, `getLevel`, `setSimpleFullscreen`, `isSimpleFullscreen`, `setMovable`, `isMovable`, and the `aspectRatio`, `movable` and `focusable` options.
- Windows: `window.setFocusable`, `isFocusable`, `setHasShadow`, `hasShadow`, `controlsArea` and `showCharacterPalette`.
- Windows 11 22H2: `window.setVibrancy`, `getVibrancy`, `setGlass`, `getGlass` and the `vibrancy` option, as Mica and Acrylic backdrops.
- Linux: `window.setTheme`, `getTheme`, `setCursorHidden`, `isCursorHidden`, `setDocumentEdited`, `isDocumentEdited`, `setMinimizable`, `isMinimizable`, `setMaximizable`, `isMaximizable`.

- One project, two sides: `+page.desktop.svelte`, `+page.server.desktop.ts`, `+layout.desktop.svelte`, `+server.desktop.ts` and `hooks.server.desktop.ts` take the place of their file in the desktop app, and the website ignores them. `desktop({ routes: { exclude } })` keeps routes out of the app. `import.meta.env.KITOP_DESKTOP` says which side the code is built for, at build time.
- Windows: the cancellable quit, `host.app.onQuitRequested`, `onBeforeQuit` and `onWillQuit`, from the last window's close, the menu, the API, Ctrl+Break and a session's end, reported as `logout`, `shutdown` or `system`.
- Windows: `host.app.metrics`, with the window whose page each process draws.
- Windows: `host.app.showAll`, `setDockIcon`, `getDockIcon`, `defaultWindowIcon`, and `setActivationPolicy`: `accessory` is out of the taskbar.
- Windows: `host.clipboard.read` and `write`, with registered formats.
- Windows: `host.dialog.sheet` and `close`: a route as a modal window owned by its parent.
- Windows: `host.menu.closePopup`, and `setDockMenu` as the taskbar's jump list, whose tasks reach the app as `menuAction`.
- Windows: file bookmarks through NTFS ids, which follow a file within its volume.
- Windows: `host.shell.startDrag`, and `share` through the system's share sheet.
- Windows: `host.system.biometrics` and `host.secureStorage.authenticate` through Windows Hello. Its prompt hasn't been run.
- Windows: `host.sessions.create` and `remove`, and the `session` option of windows, views and popovers: WebView2 profiles, with cookies per session.
- Windows: `host.sessions.setProxy`, in a browser process of the session's own. It can't change while a view is open in the session, and the default session can't have one.
- Windows: custom protocols, declared with `protocols` and answered by `host.protocol`. A response reaches the page whole, when it ends: WebView2 can't take less.
- Windows: `setContentRules`, `removeContentRules` and `listContentRules`, matched by the shell. `block-cookies` is refused, and WebSockets aren't reached.
- Windows: `scripts.register`, `scripts.unregister` and `scripts.list`, named worlds included.
- Windows: `setInputPolicy`, `getInputPolicy` and `onBeforeInput`, for what's held with Control or Alt and keys that make no character. Other rules are refused.
- Linux: `setNavigationPolicy` holds a navigation until the answer, so a refused one sends no request. `isMainFrame` is `null` there.
- Linux: `setPermissionHandler` and saved decisions, for camera, microphone, screen and location. `getUserMedia` now exists on Linux.
- Linux: `onAuthChallenge`, `allowCertificate` and `revokeCertificate`. `listClientIdentities` stays unsupported. Without a handler, a page asked for a login gets the server's answer instead of WebKit's login box.
- Linux: `find` and `clearFind`.
- Linux: `setContextMenu`, `getContextMenu` and `onContextMenu`, with the same modes as macOS. Without `debug`, a page now has no menu by default, as on macOS.
- Linux: `getDialog`, `respondToDialog` and `onJsDialog`. JavaScript dialogs are now the shell's own.
- Linux: `setAudioMuted`, `pauseMedia`, `getMediaState`, `setBackgroundThrottling` and `setRecovery`. Views now reload after a crash too, and `onLifecycle` reports `terminated`.
- Linux: `setFileDrop` with `onFileDragEnter`, `onFileDragLeave` and `onFileDrop`. `getInfo` reports real `fileDrop`, `contextMenu`, `backgroundThrottling` and `recovery` values.
- Linux: `download`, `setDownloadDirectory`, `host.downloads` and their events, with history across launches. `<a download>` works, and what a view can't show is saved instead of ignored. WebKitGTK can't pause: `pause` cancels and `resume` downloads the whole file again.
- Linux: `print`, `printToPDF` and `getPrinters`, with the options of the other platforms. `window.print()` now reports `onPrintFinished`.
- Linux: `clearData`.
- Linux: `host.sessions.cookies` and `onChanged`, HttpOnly cookies included. The default session's cookies are now kept across launches.
- Linux: `host.sessions` named profiles, private or persistent, with the `session` option of windows, views and popovers.
- Linux: `setProxy` and `getProxy` per session: HTTP, HTTP over TLS and SOCKS5, with credentials.
- Linux: custom protocols (`protocols` in the config, `host.protocol`), streaming, in every session.
- Linux: `setContentRules`, `removeContentRules` and `listContentRules`, in every session.
- Linux: `host.webview.scripts`, in the page or a named world.
- Linux: `setInputPolicy`, `getInputPolicy` and `onBeforeInput`. `meta` is the Super key.
- Windows: `onAuthChallenge`, `allowCertificate` and `revokeCertificate`, for Basic, Digest and NTLM, server certificates and client certificates.
- Windows: `listClientIdentities`, from the user's personal certificate store.
- Windows: `find` and `clearFind`.
- Windows: `getDialog`, `respondToDialog` and `onJsDialog`. JavaScript dialogs are now the shell's own.
- Windows: `setAudioMuted`, `pauseMedia` and `getMediaState`.
- Windows: `setBackgroundThrottling`. A hidden or minimized window now tells its page it's hidden, as a hidden view already did.
- Windows: `setRecovery`, and `onLifecycle` reports `terminated`.
- Windows: `setFileDrop` with `onFileDragEnter`, `onFileDragLeave` and `onFileDrop`. `getInfo` reports real `fileDrop`, `backgroundThrottling` and `recovery` values.
- Windows: `clearData`.
- Windows: `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` is honored, as with Microsoft's loader.
- An update for a signed app has to be signed by the same Apple team or Windows publisher.
- `release merge` and `make-manifest` take `--expires-in-days`: after that date, clients refuse the manifest.
- A project can be a website and a desktop app. With `desktop()` next to `sveltekit({ adapter: adapter() })`, `kitop dev` and `kitop build` are the website, on your adapter, and `--mac`, `--windows` or `--linux` make them the desktop app. `kitop init` now sets a project up this way, and `desktop({ website: false })` is a desktop app only.
- The package is ready to publish: `files`, `exports` with `types` and `svelte` conditions, `engines`, `repository`, `publishConfig`, and `bun run check:package`, which fails if the package is incomplete. It stays `private` for now.
- `kitop create` pins `kitop` to the version that ran it, and takes the required versions of SvelteKit, the adapter and Svelte from the package.
- `kitop doctor` checks the installed versions of SvelteKit, the adapter and Svelte against the ones required.
- Linux: the cancellable quit. `host.app.onQuitRequested` can veto a quit from the API, a signal, the menu or the last window closing; `onBeforeQuit` and `onWillQuit` are awaited, each within 10 seconds, with `quitCancelled` and `quitTimedOut`.
- Linux: `app.metrics`, real numbers from `/proc` for the app and what it started. No `windowId`.
- Linux: `addRecentDocument` and `clearRecentDocuments` through `GtkRecentManager`, and `showAll` for the app's own windows. `host.app.clearRecentDocuments` now exists on every OS.
- Linux: `setDockBadge`, `getDockBadge`, `setDockProgress` and `getDockProgress` through the Unity launcher signal. A badge is a number.
- Linux: `bounceDock` as the window's urgency hint, `setDockIcon`, `getDockIcon` and `setIcon` as the windows' icon, `setActivationPolicy('accessory')` as skip-taskbar and skip-pager.
- Linux: `clipboard.read` and `clipboard.write`: HTML, RTF, images, files and custom types, published together.
- Linux: `dialog.sheet` and `dialog.close`: a route of the app in a transient modal window.
- Linux: `menu.closePopup`.
- Linux: `files.createBookmark`, `openBookmark` and `releaseBookmark`: the path and the file's identity, `stale` when it was renamed or replaced.
- Linux: `power.getSystemIdleTime` on X11, `power.getThermalState` and `thermalStateChanged` from the kernel's trip points, `unavailable` where a machine has none.
- Linux: `shell.previewFile` through GNOME's previewer, `unavailable` without it. `shell.startDrag` as XDND.
- Linux: on Wayland, `host.shortcuts` and `host.capture` go through the desktop portal instead of answering `unsupported`. Run against a stand-in for the portal only.
- Linux: `getAccessibility` also reads GNOME's high-contrast switch and `GTK_THEME`.

### Fixed
- macOS: a `transparent: true` window stays transparent. Each page load updates the window's materials, and that update made the web view paint its white background again.
- macOS: `windows.create` kept `decorations: false`, `resizable: false` and `minimizable: false`: the web view's sizing put a title bar and a resizable frame back right after, so a frameless window had a title bar and was pushed under the menu bar. A frameless window now also gets the size asked for, and `window.close` closes a window without a close button instead of beeping.

- macOS: the DMG of some apps failed every time with "No space left on device" (seen with a `build.trim` build). hdiutil sized the APFS volume too small for the app; the build now gives it a size with room to spare.
- macOS signing: when codesign refuses a file, the build shows what it said, not a raw buffer. A signing identity two keychain certificates share stops the build before it signs anything, and `kitop doctor` reports it. Both list the SHA-1 of each certificate to set as `CODESIGN_IDENTITY`.
- A website whose SvelteKit doesn't show its options the way kitop reads them (`api.options`) stops with an error that names the SvelteKit version, as the desktop side does. It used to go on without them, and `.desktop` files and `routes.exclude` stopped applying without a word.
- `kitop dev --windows` and `kitop build --windows` on a Windows machine: they looked for macOS's library, ran a shell script Windows can't run, and wrote imports with backslashes. They still need Docker Desktop in Linux containers mode, or a `shell.dll` from elsewhere, and `kitop doctor` says so.
- `kitop create` on Windows named the project after its whole path.
- On macOS, a canceled download that can't be resumed no longer leaves half a file behind.
- A page with `events.emit` could read and write any file in the app's data folder, on Linux its web permissions too. It's now limited to the store, the window state and the saved tabs.
- Without `events.emit`, `host.store` and `host.windowState` reject at once with `denied`, instead of timing out as if the server didn't answer.
- A write the disk takes only part of no longer leaves a cut-off file (the store, the window state, the updater's state). What the native side saves on Windows and Linux reaches the disk before it replaces the old file.
- Updater: on a signed app, `codesign` or PowerShell not answering refuses the update. On Windows every `.exe`, `.dll` and addon is checked and signed, not just some.
- Linux: `sessions.setProxy` refuses a host that isn't one.
- Windows: a page could hand its camera, microphone and location to a frame of another origin with `allow=`. HTML pages now carry a `Permissions-Policy` that keeps them to the app. A page's own header replaces it.
- Windows signing timestamps over https by default. `notarytool` has a timeout and tries again when it gets no answer.
- Windows: a double click on a drag region could do nothing: the first press started a move loop that swallowed the second.
- A job keeps running no longer when its app dies without a word: it gets its `signal` aborted, then two seconds to leave.
- A store or window-state write is on the disk when it returns, and the store comes back from its previous save if its file goes bad.
- A check that gets no answer gives up after 30 s, a download after 60 s without a byte.
- Windows: `app.relaunch()` started nothing, so neither did the restart after a server crash: the hidden PowerShell was created without a console and exited at once.
- Windows: an update never installed, for the same reason in its helper, and a user name with an accent broke the helper's script.
- `vite dev` works with the package installed in `node_modules`: the dependency optimizer could not read its `.svelte.ts` sources.
- The package's sources type-check under an app's config, through every entry point.
- A project from `kitop create` no longer has a test that fails off macOS: the Swift sample's test only runs there.
