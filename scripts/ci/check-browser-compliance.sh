#!/usr/bin/env bash
# Browser-app compliance for App Store review: fails when Info.plist or the
# entitlements carry a key Apple bans for browsers, when Swift sources use
# UIWebView, or (with --require-schemes) when http/https are not claimed.
#   check-browser-compliance.sh [--plist FILE] [--require-schemes]
# --plist checks only that Info.plist (the self-test with a bad fixture).
# Turn on --require-schemes in ci.yml together with B1 (http/https schemes).
set -euo pipefail
cd "$(dirname "$0")/../.."

plist=WukongMind/Info.plist
only_plist=0
require_schemes=0
while [ $# -gt 0 ]; do
  case "$1" in
    --plist) plist="${2:?--plist needs a file}"; only_plist=1; shift 2 ;;
    --require-schemes) require_schemes=1; shift ;;
    *) echo "usage: $0 [--plist FILE] [--require-schemes]" >&2; exit 2 ;;
  esac
done

fail=0
bad() { echo "FAIL: $*" >&2; fail=1; }

banned_keys='NSPhotoLibraryUsageDescription NSLocationAlwaysUsageDescription NSLocationAlwaysAndWhenInUseUsageDescription NSHomeKitUsageDescription NSBluetoothAlwaysUsageDescription NSHealthShareUsageDescription NSHealthUpdateUsageDescription'
banned_entitlements='com.apple.developer.associated-domains com.apple.developer.healthkit com.apple.developer.homekit'

[ -f "$plist" ] || { echo "FAIL: $plist not found" >&2; exit 1; }

for key in $banned_keys; do
  grep -q "<key>$key</key>" "$plist" && bad "$plist has banned key $key"
done
if [ "$require_schemes" = 1 ]; then
  for scheme in http https; do
    grep -q "<string>$scheme</string>" "$plist" || bad "$plist lacks URL scheme $scheme"
  done
fi

if [ "$only_plist" = 0 ]; then
  for ent in WukongMind/*.entitlements WukongMindShare/*.entitlements; do
    [ -f "$ent" ] || continue
    for key in $banned_entitlements; do
      grep -q "<key>$key</key>" "$ent" && bad "$ent claims $key"
    done
  done
  if grep -rIn --include='*.swift' --include='*.m' --include='*.h' 'UIWebView' WukongMind WukongMindShare 2>/dev/null; then
    bad "UIWebView is used (banned)"
  fi
fi

[ "$fail" = 0 ] && echo "browser compliance: ok"
exit "$fail"
