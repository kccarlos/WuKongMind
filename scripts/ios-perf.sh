#!/usr/bin/env bash
# Browsing perf on the iPhone simulator: runs WukongMindUITests/BrowsingPerfUITests with local xcodebuild, writes the
# "wukongmind-perf/1" JSON and, with --compare, runs the extension's perf compare against a baseline.
# Usage: scripts/ios-perf.sh [--out result.json] [--compare baseline.json]
# Exit: 0 ok, 1 regression against the baseline, 2 usage, otherwise xcodebuild's or the compare's status.
# One build at a time on this Mac: it holds /tmp/wukongmind-local-xcodebuild.lock, waits for free memory, load and disk,
# keeps DerivedData on /Volumes/Ext and shuts down only the simulator it booted. The phone: scripts/device-check.sh.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SIM_NAME="iPhone 18 Pro"
LOCK=/tmp/wukongmind-local-xcodebuild.lock
OUT="" BASELINE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:?--out needs a file}"; shift 2 ;;
    --compare) BASELINE="${2:?--compare needs a baseline file}"; shift 2 ;;
    *) sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
  esac
done
[ -z "$BASELINE" ] || [ -f "$BASELINE" ] || { echo "ios-perf: no baseline $BASELINE" >&2; exit 2; }
[ -z "$BASELINE" ] || BASELINE="$(cd "$(dirname "$BASELINE")" && pwd)/$(basename "$BASELINE")"
[ -z "$OUT" ] || OUT="$(cd "$(dirname "$OUT")" && pwd)/$(basename "$OUT")"

WORK="$(mktemp -d)"
DD="/Volumes/Ext/DerivedData/ios-perf-$$"
UDID="$(xcrun simctl list devices available | grep -F "    $SIM_NAME (" | head -1 | sed -E 's/.*\(([0-9A-F-]{36})\).*/\1/')"
[ -n "$UDID" ] || { echo "ios-perf: no simulator named $SIM_NAME" >&2; exit 2; }
HAVE_LOCK=0 BOOTED=0
cleanup() {
  [ "$BOOTED" = 1 ] && xcrun simctl shutdown "$UDID" 2>/dev/null
  [ "$HAVE_LOCK" = 1 ] && rmdir "$LOCK"
  rm -rf "$WORK" "$DD"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

until mkdir "$LOCK" 2>/dev/null; do echo "ios-perf: another xcodebuild holds $LOCK, waiting"; sleep 30; done
HAVE_LOCK=1
while :; do
  free="$(memory_pressure | tail -1 | grep -oE '[0-9]+%' | tr -d %)"
  load="$(uptime | sed -E 's/.*load averages?: *([0-9]+).*/\1/')"
  disk="$(df -g / | awk 'NR==2 {print $4}')"
  [ "${free:-0}" -ge 25 ] && [ "${load:-99}" -lt 8 ] && [ "${disk:-0}" -ge 20 ] && break
  echo "ios-perf: busy (free memory ${free}%, load $load, ${disk} GB free), waiting 5 minutes"; sleep 300
done

if ! xcrun simctl list devices | grep -F "$UDID" | grep -q Booted; then
  xcrun simctl boot "$UDID" && BOOTED=1
  xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1
fi
cd "$ROOT" || exit 2
xcodebuild test -project WukongMind.xcodeproj -scheme WukongMind -destination "id=$UDID" -derivedDataPath "$DD" \
  -parallel-testing-enabled NO -only-testing:WukongMindUITests/BrowsingPerfUITests CODE_SIGNING_ALLOWED=NO \
  > "$WORK/xcodebuild.log" 2>&1
status=$?
json="$(sed -n 's/^BROWSING-PERF-JSON | //p' "$WORK/xcodebuild.log" | tail -1)"
if [ -z "$json" ]; then
  tail -40 "$WORK/xcodebuild.log" >&2
  echo "ios-perf: the test wrote no BROWSING-PERF-JSON line (xcodebuild exit $status)" >&2
  exit "${status/#0/1}"
fi
printf '%s\n' "$json" > "${OUT:-$WORK/result.json}"
[ -z "$OUT" ] || echo "ios-perf: result in $OUT"
[ "$status" = 0 ] || echo "ios-perf: xcodebuild exited $status" >&2
if [ -n "$BASELINE" ]; then
  node --disable-warning=ExperimentalWarning Extension/test/bench/perf/cli.ts compare \
    "$BASELINE" "${OUT:-$WORK/result.json}" --fail-on-regression || exit 1
fi
exit "$status"
