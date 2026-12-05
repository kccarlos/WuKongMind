#!/usr/bin/env bash
# Agent bench, agent mode: the helper an evaluator (person or Claude session) uses to play the model. See README.md.
#   agent.sh wait [secs]     wait for the next unanswered model request; prints the task brief path and request-N.md
#   agent.sh reply '<json>'  answer it: {"text": "..."} or {"tool_calls": [{"name": "...", "arguments": {...}}]}
#   agent.sh status          which tasks have a result so far
set -euo pipefail
RUN="${BENCH_RUN_DIR:?set BENCH_RUN_DIR to the run directory given to cli.ts agent --run-dir}"

pending() {
  local dir n
  for dir in "$RUN"/*/relay; do
    [[ -d $dir ]] || continue
    n=1
    while [[ -f "$dir/request-$n.json" ]]; do
      if [[ ! -f "$dir/reply-$n.json" ]]; then echo "$dir $n"; return 0; fi
      n=$((n + 1))
    done
  done
  return 1
}

case "${1:-}" in
  wait)
    secs="${2:-120}"
    for _ in $(seq 1 $((secs * 5))); do
      if read -r dir n < <(pending); then
        echo "TASK $(dirname "$dir")/brief.md"
        echo "REQUEST $dir/request-$n.md"
        exit 0
      fi
      sleep 0.2
    done
    echo "NONE (no pending request; the run may be finished: see agent.sh status)" ;;
  reply)
    read -r dir n < <(pending) || { echo "nothing to answer" >&2; exit 1; }
    printf '%s\n' "${2:?reply json}" | node -e 'JSON.parse(require("fs").readFileSync(0, "utf8"))' || { echo "reply is not JSON" >&2; exit 1; }
    printf '%s\n' "$2" > "$dir/reply-$n.json.tmp" && mv "$dir/reply-$n.json.tmp" "$dir/reply-$n.json"
    echo "answered $(basename "$(dirname "$dir")") request-$n" ;;
  status)
    for dir in "$RUN"/*/; do
      [[ -f "$dir/brief.md" ]] || continue
      if [[ -f "$dir/observation.json" ]]; then echo "done    $(basename "$dir")"; else echo "running $(basename "$dir")"; fi
    done
    [[ -f "$RUN/result.md" ]] && echo "result: $RUN/result.md" || true ;;
  *) echo "usage: agent.sh wait [secs] | reply '<json>' | status" >&2; exit 2 ;;
esac
