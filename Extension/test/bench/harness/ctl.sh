#!/usr/bin/env bash
# Evaluation only. Helper for steering driver.eval.ts by hand (see README.md).
#   ctl.sh cmd '<json>'      write the next cmd-N.json and wait (up to 60 s) for its output
#   ctl.sh wait [secs]       wait until the relay holds an unanswered request, or the timeout passes; prints its path
#   ctl.sh reply '<json>'    answer the oldest unanswered request
set -euo pipefail
RUN="${EVAL_RUN_DIR:?set EVAL_RUN_DIR}"
RELAY="$RUN/relay"

pending() {
  local n=1
  while [[ -f "$RELAY/request-$n.json" ]]; do
    if [[ ! -f "$RELAY/reply-$n.json" ]]; then echo "$n"; return 0; fi
    n=$((n + 1))
  done
  return 1
}

case "$1" in
  cmd)
    n=1
    while [[ -f "$RUN/cmd-$n.json" ]]; do n=$((n + 1)); done
    printf '%s\n' "$2" > "$RUN/cmd-$n.json.tmp" && mv "$RUN/cmd-$n.json.tmp" "$RUN/cmd-$n.json"
    for _ in $(seq 1 300); do
      if [[ -f "$RUN/cmd-$n.out.json" ]]; then cat "$RUN/cmd-$n.out.json"; exit 0; fi
      sleep 0.2
    done
    echo "timeout waiting for cmd-$n" >&2; exit 1 ;;
  wait)
    secs="${2:-60}"
    for _ in $(seq 1 $((secs * 5))); do
      if n=$(pending); then echo "$RELAY/request-$n.md"; exit 0; fi
      sleep 0.2
    done
    echo "no pending request"; exit 0 ;;
  reply)
    n=$(pending) || { echo "nothing to answer" >&2; exit 1; }
    printf '%s\n' "$2" > "$RELAY/reply-$n.json.tmp" && mv "$RELAY/reply-$n.json.tmp" "$RELAY/reply-$n.json"
    echo "answered request-$n" ;;
  *) echo "usage: ctl.sh cmd|wait|reply" >&2; exit 2 ;;
esac
