#!/bin/sh
# What an updated app does with the secrets its earlier version stored: secureStorage's own code in two builds
# signed by one team, and in a stranger's. macOS, by hand: it takes an Apple signing identity, which CI hasn't
# (the keychain knows an app by its team). No window; one throwaway service in the login keychain, removed after.
# Usage: test/keychain-update.sh [identity's SHA-1]   (default: the first valid one)
cd "$(dirname "$0")/.." || exit 1
identity=${1:-$(security find-identity -v -p codesigning | awk '/Apple Development|Developer ID Application/ { print $2; exit }')}
[ -n "$identity" ] || { echo "no Apple signing identity"; exit 1; }
dir=$(mktemp -d); service="dev.kitop.keychain-update.$$.$(date +%s)"
trap 'while security delete-generic-password -s "$service" >/dev/null 2>&1; do :; done; rm -rf "$dir"' EXIT
for build in 1 2 stranger; do
  clang++ -std=c++17 -fobjc-arc -Wall -Wno-unused-function -Wl,-sectcreate,__TEXT,__build,/dev/stdin test/keychain-update.mm -o "$dir/$build" \
    -framework Cocoa -framework WebKit -framework Security -framework LocalAuthentication <<EOF || exit 1
$build
EOF
done
codesign -f -s "$identity" -i dev.kitop.keychain-update --options runtime "$dir/1" "$dir/2" 2>/dev/null || { echo "codesign failed"; exit 1; }
codesign -f -s - -i dev.kitop.stranger "$dir/stranger" 2>/dev/null
failed=0
check() { [ "$2" = "$3" ] && echo "ok    $1" || { echo "FAIL  $1: $2, expected $3"; failed=1; }; }
run() { "$dir/$1" "$2" "$service" $3 $4 2>/dev/null; }

check "1 stores" "$(run 1 setPassword alice one)" null
check "2 reads it" "$(run 2 getPassword alice)" one
check "a stranger doesn't read it" "$(run stranger getPassword alice)" denied
check "a stranger doesn't delete it" "$(run stranger deletePassword alice)" denied
check "still there" "$(run 2 getPassword alice)" one
check "2 deletes it" "$(run 2 deletePassword alice)" null
check "gone" "$(run 1 getPassword alice)" null
check "1 stores another" "$(run 1 setPassword bob two)" null
check "2 stores its own" "$(run 2 setPassword carol three)" null
check "2 deletes the service's" "$(run 2 deletePassword)" null
check "bob's gone" "$(run 1 getPassword bob)" null
check "carol's gone" "$(run 2 getPassword carol)" null
exit $failed
