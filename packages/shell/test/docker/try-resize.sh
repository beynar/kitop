#!/bin/sh
mkdir -p /work
cd /src
tar -cf - --exclude=node_modules --exclude=.desktop --exclude=.svelte-kit --exclude=native/build packages/shell examples/panes | tar -xf - -C /work
(cd /work/packages/shell && bun install >/dev/null 2>&1)
SESSION_SH=/work/packages/shell/test/docker/session.sh . /work/packages/shell/test/docker/session.sh
cd /work/examples/panes
bun install >/dev/null 2>&1
export VITE_PANES_RETAIN=1
bunx --bun vite build 2>&1 | grep -E " error|✓ /" | tail -1
bad=0
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 60000 tests/retain.test.ts || bad=1
XDG_DATA_HOME="$(mktemp -d)" bun test --timeout 120000 tests/resize-bench.test.ts || bad=1
XDG_DATA_HOME="$(mktemp -d)" RETAIN_DEV=1 bun test --timeout 60000 tests/retain.test.ts || bad=1
exit $bad
