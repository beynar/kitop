#!/bin/sh
# The package as a consumer gets it: pack it, install the tarball, `kitop create` from that install,
# install the tarball in the new project, then doctor, types, build, the built app, `vite dev`. Then
# `kitop init` on an app that exists (init.sh).
# The examples link the shell, so they prove none of this: linked sources are not treated like a
# package in node_modules, and they bring files the tarball may not have.
# All of it outside the checkout, so nothing can resolve through the repo.
# From the host: test/docker/run.sh pack (also the end of run.sh e2e)
set -e
src=/src/packages/shell
[ -n "$DBUS_SESSION_BUS_ADDRESS" ] || SESSION_SH=$src/test/docker/session.sh . "$src/test/docker/session.sh"

T=$(mktemp -d)
mkdir "$T/shell"
(cd "$src" && tar -cf - --exclude=node_modules --exclude=native/build --exclude=test/docker/results .) | tar -xf - -C "$T/shell"
step() { echo "── $1"; }
quiet() { "$@" >"$T/out.log" 2>&1 || { tail -40 "$T/out.log"; return 1; }; }

step "bun pm pack"
(cd "$T/shell" && bun pm pack --destination "$T" --quiet >/dev/null && bun scripts/check-package.ts)
version=$(bun -p "require('$T/shell/package.json').version")
tgz=$T/kitop-$version.tgz

# Exercise npm's lifecycle and install the tarball from the publisher itself.
step "npm publish --dry-run, then npm pack"
cd "$T/shell"
test -s "$tgz"
# An already published version would fail even a dry run. Test the lifecycle without the registry.
out=$(PATH=/opt/node/bin:$PATH npm publish --dry-run --offline --cache "$T/cache" --tag latest --access public 2>&1) || { echo "$out"; exit 1; }
echo "$out" | grep -Fq "kitop@$version is complete." || { echo "$out"; exit 1; }
echo "$out" | tail -2
mkdir "$T/npm"
PATH=/opt/node/bin:$PATH npm pack --ignore-scripts --silent --pack-destination "$T/npm"
tgz=$T/npm/kitop-$version.tgz
test -s "$tgz"
cd "$T"
rm -rf "$T/shell"

step "kitop create, from the installed tarball"
mkdir "$T/cli"
cd "$T/cli"
echo '{ "name": "cli", "private": true }' > package.json
quiet bun add "$tgz"
bunx kitop create "$T/hello"
cd "$T/hello"
grep -q "\"kitop\": \"$version\"" package.json || { echo "create did not pin kitop to $version:"; cat package.json; exit 1; }

step "bun install (the tarball in place of the version it pinned)"
sed -i "s|\"kitop\": \"$version\"|\"kitop\": \"file:$tgz\"|" package.json
cp -R "$src/test/docker/pack-app/." .
quiet bun install
[ -d node_modules/kitop ] && [ ! -L node_modules/kitop ] || { echo "kitop is not installed as a package"; exit 1; }
[ ! -e node_modules/kitop/native/build ] || { echo "the tarball ships native/build"; exit 1; }

step "kitop doctor"
bunx kitop doctor

# Sources in node_modules are checked under the app's config, and skipLibCheck doesn't cover them:
# any error here lands on every consumer. Through every entry point, not just what the sample uses.
step "types, through every export"
bun -e "
  const { exports } = await Bun.file('node_modules/kitop/package.json').json();
  const entries = Object.keys(exports).filter((k) => k !== './package.json' && !k.endsWith('.js'));
  await Bun.write('src/all-exports.ts', entries.map((k) => 'import \'kitop' + k.slice(1) + '\';').join('\n') + '\n');
"
bunx tsc --noEmit
rm src/all-exports.ts

step "vite build (libshell compiled from the installed sources)"
quiet bunx --bun vite build
if grep -E 'const_tag_deprecated|kitop:hydration-marker.*SOURCEMAP_BROKEN' "$T/out.log"; then
  echo "kitop create emitted a deprecated Svelte tag or an incomplete source map"
  exit 1
fi
[ -f node_modules/kitop/native/build/linux-*/libshell.so ] || { echo "libshell was not built from the installed package"; exit 1; }

step "the built app"
bun test --timeout 60000 tests/

step "vite dev"
DESKTOP_TEST_DEV=1 bun test --timeout 180000 tests/

step "a website too: sveltekit({ adapter }), desktop()"
rm -rf .desktop build site
sed -i -e "s/sveltekit({/sveltekit({ adapter: { name: 'pack-test', adapt: (b) => { b.writeClient('site\/client'); b.writeServer('site\/server'); } },/" -e "s/desktop({ website: false })/desktop()/" vite.config.ts
grep -q pack-test vite.config.ts
grep -q 'desktop()' vite.config.ts
sed -i "s/desktop()/desktop({ routes: { exclude: ['\/web-only'] } })/" vite.config.ts
mkdir -p src/routes/where src/routes/web-only src/routes/only-desktop
cat > src/routes/where/+page.svelte <<'PAGE'
<p>host is {host.available ? 'the desktop' : 'a website'}</p>
PAGE
# One side's files and imports: none of it may reach the other side's build.
cat > src/routes/where/+page.desktop.svelte <<'PAGE'
<script lang="ts">
  import type { PageProps } from './$types';
  let { data }: PageProps = $props();
</script>
<p>SIDE_DESKTOP_PAGE {data.from}</p>
PAGE
cat > src/routes/where/+page.server.ts <<'PAGE'
export const load = () => ({ from: 'SIDE_WEB_LOAD' });
PAGE
cat > src/routes/where/+page.server.desktop.ts <<'PAGE'
import { heavy } from '../../lib/side-heavy';
import type { PageServerLoad } from './$types';
export const load: PageServerLoad = () => ({ from: heavy() });
PAGE
cat > src/lib/side-heavy.ts <<'PAGE'
export const heavy = () => 'SIDE_DESKTOP_DEP';
PAGE
cat > src/lib/side-const.ts <<'PAGE'
export const constant = () => 'SIDE_CONSTANT_DEP';
PAGE
echo '<p>SIDE_WEB_ONLY</p>' > src/routes/web-only/+page.svelte
echo '<p>SIDE_WEB_ONLY_SKELETON</p>' > src/routes/web-only/skeleton.svelte
echo '<p>SIDE_ONLY_DESKTOP</p>' > src/routes/only-desktop/+page.desktop.svelte
echo '<p>SIDE_ONLY_DESKTOP_SKELETON</p>' > src/routes/only-desktop/skeleton.svelte
cat > src/hooks.server.ts <<'PAGE'
export const handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  response.headers.set('x-side-hook', 'web');
  if (import.meta.env.KITOP_DESKTOP) response.headers.set('x-side-const', (await import('./lib/side-const')).constant());
  return response;
};
PAGE
cat > src/hooks.server.desktop.ts <<'PAGE'
export const handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  response.headers.set('x-side-hook', 'SIDE_DESKTOP_HOOK');
  if (import.meta.env.KITOP_DESKTOP) response.headers.set('x-side-const', (await import('./lib/side-const')).constant());
  return response;
};
PAGE
quiet bunx kitop build
[ -d site/server ] || { echo "the project's adapter didn't build the website"; exit 1; }
[ ! -e .desktop/dist ] || { echo "the website's build packaged a desktop app"; exit 1; }
for marker in SIDE_DESKTOP_PAGE SIDE_DESKTOP_DEP SIDE_DESKTOP_HOOK SIDE_ONLY_DESKTOP SIDE_CONSTANT_DEP; do
  if grep -rq "$marker" site; then echo "$marker is in the website's build"; exit 1; fi
done
grep -rq SIDE_WEB_ONLY site || { echo "the website lost a route only the app excludes"; exit 1; }
grep -rq SIDE_WEB_ONLY_SKELETON site/client || { echo "the website lost a route skeleton"; exit 1; }
bunx kitop dev --port 4188 --strictPort >dev.log 2>&1 &
dev=$!
for i in $(seq 1 40); do curl -sf http://localhost:4188/where -o where.html && break; sleep 1; done
# A route file added while it runs reaches SvelteKit through the links.
mkdir -p src/routes/added-later
echo '<p>SIDE_ADDED_LATER</p>' > src/routes/added-later/+page.svelte
for i in $(seq 1 20); do curl -sf http://localhost:4188/added-later -o added.html && grep -q SIDE_ADDED_LATER added.html && break; sleep 1; done
kill "$dev" 2>/dev/null || true
grep -q SIDE_ADDED_LATER added.html 2>/dev/null || { echo "a route added during dev didn't appear:"; cat added.html dev.log; exit 1; }
grep -q "a website" where.html 2>/dev/null || { echo "the website's page didn't render:"; cat where.html dev.log; exit 1; }
if bunx kitop dev --mac 2>/dev/null; then echo "kitop dev --mac ran on Linux"; exit 1; fi
quiet bunx kitop build --linux
ls .desktop/dist/*.tar.gz >/dev/null
grep -rq SIDE_ONLY_DESKTOP_SKELETON .svelte-kit/output/client || { echo "the desktop app lost a route skeleton"; exit 1; }
if grep -rq SIDE_WEB_ONLY_SKELETON .svelte-kit/output/client; then echo "the app includes an excluded skeleton"; exit 1; fi
# With its own files, on the desktop: the real app, asked for real.
cat > tests/sides.test.ts <<'TEST'
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { launch, type AppHandle } from 'kitop/test';

let app: AppHandle;
beforeAll(async () => (app = await launch()));
afterAll(() => app?.close());
const get = (path: string) => app.eval<{ status: number; text: string; hook: string | null; constant: string | null }>(`fetch('${path}').then(async (r) => ({ status: r.status, text: await r.text(), hook: r.headers.get('x-side-hook'), constant: r.headers.get('x-side-const') }))`);

test('a .desktop file takes the place of its route file, and its imports come along', async () => {
  const where = await get('/where');
  expect(where.text).toContain('SIDE_DESKTOP_PAGE');
  expect(where.text).toContain('SIDE_DESKTOP_DEP');
  expect(where.text).not.toContain('SIDE_WEB_LOAD');
});
test('a route only the desktop has, and one it leaves out', async () => {
  expect((await get('/only-desktop')).text).toContain('SIDE_ONLY_DESKTOP');
  expect((await get('/web-only')).status).toBe(404);
});
test('hooks.server.desktop.ts is the hooks file, and the constant says desktop', async () => {
  const home = await get('/');
  expect(home.hook).toBe('SIDE_DESKTOP_HOOK');
  expect(home.constant).toBe('SIDE_CONSTANT_DEP');
});
TEST
bun test --timeout 60000 tests/sides.test.ts
# What SvelteKit generates for the links serves the real files' `./$types`.
rm -rf site
bunx tsc --noEmit -p . 2>&1 | grep -E "^src/(routes/(where|only-desktop)|lib/side)" && { echo "types of the .desktop files don't resolve"; exit 1; }
true

# An app that exists already, converted with this tarball: its website on Node, its desktop app.
cd /
rm -rf "$T/hello" "$T/cli"
sh "$src/test/docker/init.sh" "$tgz"

rm -rf "$T"
