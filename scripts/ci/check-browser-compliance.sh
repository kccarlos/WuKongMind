#!/usr/bin/env bash
# Browser-app compliance for App Store review: fails when Info.plist or the
# entitlements carry a key Apple bans for browsers, when Swift sources use
# UIWebView, a web-browser entitlement, or when http/https are not claimed as URL schemes.
#   check-browser-compliance.sh [--plist FILE]
# --plist checks only that Info.plist (the self-test with a bad fixture).
set -euo pipefail
cd "$(dirname "$0")/../.."

plist=WukongMind/Info.plist
only_plist=0
while [ $# -gt 0 ]; do
  case "$1" in
    --plist) plist="${2:?--plist needs a file}"; only_plist=1; shift 2 ;;
    *) echo "usage: $0 [--plist FILE]" >&2; exit 2 ;;
  esac
done

fail=0
bad() { echo "FAIL: $*" >&2; fail=1; }

banned_keys='NSPhotoLibraryUsageDescription NSLocationAlwaysUsageDescription NSLocationAlwaysAndWhenInUseUsageDescription NSHomeKitUsageDescription NSBluetoothAlwaysUsageDescription NSHealthShareUsageDescription NSHealthUpdateUsageDescription'
# web-browser: Apple has not granted it; claiming it would break signing. A later one-line task adds it after the grant.
banned_entitlements='com.apple.developer.web-browser com.apple.developer.associated-domains com.apple.developer.healthkit com.apple.developer.homekit'

[ -f "$plist" ] || { echo "FAIL: $plist not found" >&2; exit 1; }

for key in $banned_keys; do
  grep -q "<key>$key</key>" "$plist" && bad "$plist has banned key $key"
done
for scheme in http https; do
  grep -q "<string>$scheme</string>" "$plist" || bad "$plist lacks URL scheme $scheme"
done

if [ "$only_plist" = 0 ]; then
  for ent in WukongMind/*.entitlements WukongMindShare/*.entitlements; do
    [ -f "$ent" ] || continue
    for key in $banned_entitlements; do
      grep -q "<key>$key</key>" "$ent" && bad "$ent claims $key"
    done
  done
  if grep -rIn --include='*.swift' --include='*.m' --include='*.h' 'UIWebView' WukongMind WukongMindShare WukongMindWidgets 2>/dev/null; then
    bad "UIWebView is used (banned)"
  fi
fi

[ "$fail" = 0 ] && echo "browser compliance: ok"
exit "$fail"
