#!/usr/bin/env bash
# Wait until a booted simulator's first-boot work is over, so the tests get the machine to themselves.
#
# On the runner image xcode-27-arm64 20261216.0451.1 a new simulator starts over 200 system processes, and the 3-CPU
# runner's load average stays above 400 for minutes (about 100 some 13 minutes after boot, and falling). Tests started
# in that time ran out of their limits, other ones each time (docs/wukongmind/flaky-tests.md). A calm machine passes
# here at once.
#
# Env:
#   CALM_LOAD      1-minute load average that counts as calm (default 40)
#   CALM_MINUTES   longest wait; the tests then start anyway, with a warning (default 18)
set -euo pipefail

limit="${CALM_LOAD:-40}"
minutes="${CALM_MINUTES:-18}"

# macOS prints "{ 1.23 4.56 7.89 }".
load() { sysctl -n vm.loadavg | tr -d '{}' | awk '{print $1}'; }

started=$SECONDS
while :; do
  now="$(load)"
  waited=$((SECONDS - started))
  if awk -v now="$now" -v limit="$limit" 'BEGIN { exit !(now < limit) }'; then
    echo "Calm after ${waited} s (load average $now)."
    exit 0
  fi
  if ((waited >= minutes * 60)); then
    echo "::warning::The runner is still busy after $minutes minutes (load average $now); testing anyway"
    exit 0
  fi
  echo "$(date +%H:%M:%S) load average $now"
  sleep 30
done
