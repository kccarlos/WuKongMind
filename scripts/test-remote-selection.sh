#!/usr/bin/env bash
# Checks remote-test.sh's selection rule with the real scripts/ci/run-tests.sh (no mini).
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
die() { echo "ERROR: $1" >&2; exit 1; }
eval "$(sed -n '/^skip_manual_suites() {/,/^}/p' "$SCRIPT_DIR/remote-test.sh")"

all=-only-testing:WukongMindTests
skips="$("$SCRIPT_DIR/ci/run-tests.sh" unit --print | grep '^-skip-testing:')"
ui=-only-testing:WukongMindUITests
ui_skips="$("$SCRIPT_DIR/ci/run-tests.sh" ui --print | grep '^-skip-testing:')"
check() { # check <expected> <args...>
  local want="$1"; shift
  EXTRA=("$@"); skip_manual_suites
  [[ "$(printf '%s\n' "${EXTRA[@]}")" == "$want" ]] || die "$*: got ${EXTRA[*]}"
}
check "$all"$'\n'"$skips" "$all"
check "$ui"$'\n'"$ui_skips" "$ui"
check "$all"$'\n'-quiet$'\n'"$skips" "$all" -quiet
for args in "$all/DrawerPerformanceTests" "$all $all/HistoryRetentionTriggerPerfTests" \
  "$all -skip-testing:WukongMindTests/CoreTests" "$all -only-testing:WukongMindUITests" \
  "$ui/HomeUITests" "-quiet"; do
  # shellcheck disable=SC2086 # split into arguments on purpose
  check "${args// /$'\n'}" $args
done
echo "ok"
