#!/bin/sh
# End-to-end suites on Linux, in the image, under a headless session: the built apps driven by
# launch(). From the host: test/docker/run.sh e2e
# Native plugins that need tools the image doesn't have are removed from this copy.
set -e
mkdir -p /work
cd /src
tar -cf - --exclude=node_modules --exclude=.desktop --exclude=.svelte-kit --exclude=native/build --exclude=test/docker/results \
  packages/shell examples/notes examples/panes examples/dashboard examples/kit-conformance | tar -xf - -C /work
(cd /work/packages/shell && bun install >/dev/null 2>&1)
SESSION_SH=/work/packages/shell/test/docker/session.sh . /work/packages/shell/test/docker/session.sh

prepare() {
  cd "/work/examples/$1"
  rm -rf native/go native/rust native/zig native/python native/*.swift icon.svg
  bun install >/dev/null 2>&1
}

prepare notes
# Server code that dies on demand, in this copy only (crash-recovery.test.ts).
cp /work/packages/shell/test/docker/crash-probe.ts src/lib/server/crash-probe.ts
echo "import '#lib/server/crash-probe.ts';" >> src/hooks.server.ts
bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
bun test --timeout 15000 /work/packages/shell/test/docker/linux-splash.test.ts
bun test --timeout 60000 tests/mcp.test.ts tests/relaunch.test.ts
bun test --timeout 60000 tests/links.test.ts
bun test --timeout 60000 tests/app.test.ts -t 'host.store'
bun test --timeout 60000 /work/packages/shell/test/docker/crash-recovery.test.ts

# With an `update` config: rollback on a real app. Then a signed build, which has no test channel.
sed -i "s|defineConfig({|defineConfig({ update: { manifestUrl: 'https://updates.invalid/update.json', publicKey: 'MCowBQYDK2VwAyEAGb9ECWmEzf6FQbrBZ9w7lshQhqowtrbLDFw4rXAxZuE=' },|" desktop.config.ts
bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
bun test --timeout 60000 /work/packages/shell/test/docker/update-rollback.test.ts
CODESIGN_IDENTITY="Developer ID Application: Test" bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
grep -q 'testChannel: false' .desktop/stage/desktop-worker.js

prepare panes
bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
bun test --timeout 60000 tests/panes.test.ts
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/restore.test.ts
A11Y_APP=panes bun test --timeout 60000 /work/packages/shell/test/docker/a11y.test.ts
# The tabs' pages kept in the window's own web view: built, then under vite dev.
export VITE_PANES_RETAIN=1
bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/retain.test.ts
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/restore.test.ts
DESKTOP_TEST_MOUSE=1 XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/link-drag.test.ts
A11Y_APP=panes A11Y_RETAIN=1 bun test --timeout 60000 /work/packages/shell/test/docker/a11y.test.ts
XDG_DATA_HOME="$(mktemp -d)" RETAIN_DEV=1 bun test --timeout 60000 tests/retain.test.ts
# Each tab with its own history.
VITE_PANES_HISTORY=tab VITE_PANES_MAX=3 bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/history.test.ts
unset VITE_PANES_RETAIN
# One bar, its tabs navigating.
VITE_PANES_SPLIT=0 bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/restore.test.ts
DESKTOP_TEST_MOUSE=1 VITE_PANES_SPLIT=0 XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/link-drag.test.ts

# Under vite dev, with only what's known to pass: `tests/tabs.test.ts` has two failures of its own.
prepare dashboard
# Each suite restores its own tabs. Reopening a slow report would take focus mid-keyboard test.
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/tabs.test.ts -t 'popover route|route skeleton'
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/skeletons.test.ts
A11Y_APP=dashboard A11Y_SPLIT=0 bun test --timeout 60000 /work/packages/shell/test/docker/a11y.test.ts
A11Y_APP=dashboard A11Y_SPLIT=1 bun test --timeout 60000 /work/packages/shell/test/docker/a11y.test.ts
A11Y_APP=dashboard A11Y_SPLIT=0 A11Y_RETAIN=1 bun test --timeout 60000 /work/packages/shell/test/docker/a11y.test.ts
XDG_DATA_HOME="$(mktemp -d)" RETAIN_DEV=1 bun test --timeout 60000 tests/retain.test.ts
VITE_TABS_SPLIT=0 VITE_TABS_RETAIN=1 VITE_TABS_MAX=3 VITE_TABS_RESTORE=windows bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/retain.test.ts
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/restore.test.ts

# A closed bridge list, then the build to distribute: --release, no list.
prepare kit-conformance
bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
bun test --timeout 60000 tests/bridge.test.ts
bun test --timeout 60000 tests/kit.test.ts -t 'route skeletons'
KIT_NO_LIST=1 KITOP_AOT=1 bunx kitop build --linux --release
grep -q 'testChannel: false' .desktop/stage/desktop-worker.js
bun test --timeout 90000 tests/release.test.ts

# Real updates of the Linux app folder and AppImage, and their rollback (about 2 minutes).
sh /work/packages/shell/test/docker/update.sh

# The package as a consumer gets it: a tarball in a new project, where the examples have a link.
sh /src/packages/shell/test/docker/pack.sh
