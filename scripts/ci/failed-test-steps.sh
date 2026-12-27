#!/usr/bin/env bash
# The last raw log lines of every test that did not pass, so the job log alone shows where it stopped. A test that ran
# into its time allowance has no error line of its own, and the beautified output drops its steps.
#
# Usage: scripts/ci/failed-test-steps.sh [tests.log] [lines per test, default 30]
set -euo pipefail

log="${1:-tests.log}"
lines="${2:-30}"
[[ -f "$log" ]] || exit 0

awk -v max="$lines" '
  function report(   i) {
    if (name == "") return
    print "== " name
    for (i = (n > max ? n - max + 1 : 1); i <= n; i++) print substr(step[i], 1, 300)
  }
  /Test Case .* started/ {
    report()   # the one before never ended
    name = $0; sub(/.*Test Case ./, "", name); sub(/. started.*/, "", name)
    n = 0
    next
  }
  name != "" { step[++n] = $0 }
  /Test Case .* (passed|skipped) \(/ { name = "" }
  /Test Case .* failed \(/ { report(); name = "" }
  END { report() }
' "$log"
