#!/usr/bin/env bash
# Run one test shard with `xcodebuild test-without-building` against the
# products from scripts/ci/build-for-testing.sh.
#
# Usage: scripts/ci/run-tests.sh <shard> [--print]
#   --print   only print the xcodebuild test selection (no run)
#
# Env:
#   DESTINATION   xcodebuild destination on this runner (pick-simulator.sh)
#   PRODUCTS      directory holding *.xctestrun and Debug-iphonesimulator/
#                 (default DerivedData/Build/Products)
#   RESULT        result bundle (default TestResults.xcresult)
#   LOG           raw xcodebuild log (default tests.log)
#
# Each shard is a whole test bundle minus the MANUAL list, so a test that is
# added or renamed runs in CI by itself. No retries: a test that fails once
# fails the run (docs/CI.md, "No test retries").
set -euo pipefail

shard="${1:?usage: run-tests.sh <shard> [--print]}"
print_only=false
[[ "${2:-}" == --print ]] && print_only=true

# Never in CI. Run with scripts/remote-test.sh or scripts/device-check.sh.
# DrawerPerformanceTests only prints numbers. PastedBookPerformanceTests and
# HistoryRetentionTriggerPerfTests assert time limits that a busy shared runner breaks: run them on a quiet Mac.
# HistoryRetentionTriggerPerfTests must pass before each release tag (docs/wukongmind/README.md, release steps).
# AgentSpeedTests likewise: run it on a quiet Mac mini after changing the scrubbers or what Send does.
# HistoryForgetPerfTests too: after changing how HistoryStore deletes a site.
# ScriptsSpeedTests: the scripts page's speed gates on 300 seeded scripts; run it on a quiet Mac mini.
UNIT_MANUAL=(DrawerPerformanceTests HistoryRetentionTriggerPerfTests AgentSpeedTests PastedBookPerformanceTests HistoryForgetPerfTests ScriptsSpeedTests)

# UI tests that measure, take store screenshots or need a key and a live site.
# Everything else in WukongMindUITests runs on every push to main.
UI_MANUAL=(
  AppStoreScreenshotTests
  BrowsingPerfUITests
  LongThreadDrawerPerfUITests
  OneLoopLiveAcceptanceUITests
  VoiceAnywhereLiveAcceptanceUITests
  PhysicalDeviceSmokeTests/testLiveBrowserAgentDarkAndHideSidebar
)

# About half of the UI suite's time; shard ui-2 is the rest, so a new class
# lands there. Rebalance from real timings when one shard runs much longer.
UI_1=(
  AgentRingUITests
  BrowserBarMorphUITests
  BrowserTabsUITests
  DrawerUITests
  HomeUITests
  SettingsNavigationUITests
  SuggestionRowUITests
)

# Plain loops, no mapfile: macOS ships bash 3.2.
args=()
only() { local target="$1" t; shift; for t in "$@"; do args+=("-only-testing:$target${t:+/$t}"); done; }
skip() { local target="$1" t; shift; for t in "$@"; do args+=("-skip-testing:$target/$t"); done; }

case "$shard" in
  unit)
    only WukongMindTests ""
    skip WukongMindTests "${UNIT_MANUAL[@]}" ;;
  ui)
    only WukongMindUITests ""
    skip WukongMindUITests "${UI_MANUAL[@]}" ;;
  ui-1)
    only WukongMindUITests "${UI_1[@]}" ;;
  ui-2)
    only WukongMindUITests ""
    skip WukongMindUITests "${UI_MANUAL[@]}" "${UI_1[@]}" ;;
  *)
    echo "Unknown shard '$shard' (unit, ui, ui-1, ui-2)" >&2
    exit 2 ;;
esac

# Per-test cap: far above any normal test, so only a hang reaches it.
allowance=300

if $print_only; then
  printf '%s\n' "${args[@]}"
  echo "-maximum-test-execution-time-allowance $allowance"
  exit 0
fi

: "${DESTINATION:?set DESTINATION (scripts/ci/pick-simulator.sh)}"
products="${PRODUCTS:-DerivedData/Build/Products}"
result="${RESULT:-TestResults.xcresult}"
log="${LOG:-tests.log}"

shopt -s nullglob
runs=("$products"/*.xctestrun)
if [[ ${#runs[@]} -ne 1 ]]; then
  echo "Expected one .xctestrun in $products, found ${#runs[@]}" >&2
  exit 1
fi

formatter=(cat)
if command -v xcbeautify >/dev/null; then formatter=(xcbeautify --renderer github-actions); fi

# Raw log lines get a wall-clock prefix (the beautified output arrives in
# bursts, so its GitHub timestamps say little about where time went).
# xcbeautify gets the lines without the prefix, or it can't parse them.
stamp() { perl -MPOSIX -ne '$|=1; print strftime("%H:%M:%S ", localtime), $_'; }
unstamp() { perl -pe '$|=1; s/^\d\d:\d\d:\d\d //'; }

run_tests() {
  set -o pipefail
  xcodebuild test-without-building \
    -xctestrun "${runs[0]}" \
    -destination "$DESTINATION" \
    "${args[@]}" \
    -parallel-testing-enabled NO \
    -test-timeouts-enabled YES \
    -maximum-test-execution-time-allowance "$allowance" \
    -resultBundlePath "$result" \
    2>&1 | stamp | tee "$log" | unstamp | "${formatter[@]}"
}

# Retry the whole run once, only when the test runner never launched.
if ! run_tests; then
  grep -q "Lost pending connection to the test runner" "$log" || exit 1
  echo "::warning::Test runner never launched (Lost pending connection); retrying once"
  rm -rf "$result"
  run_tests
fi
