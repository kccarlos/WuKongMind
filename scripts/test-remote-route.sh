#!/usr/bin/env bash
# Checks where remote-test.sh sends a run (the table in --help), with a temp HOME and no mini.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp"
take() { sed -n "/^$1() {/,/^}/p" "$here/remote-test.sh"; }
fail=0
check() { # check <what> <got> <want>
  echo "$1: $2"
  [[ "$2" == "$3" ]] || { echo "FAIL: expected $3"; fail=1; }
}

# --- what counts as a busy mini (the real probe, run against a temp lock dir)
REMOTE_BASE=rt; BUILD_LOCK=build; SIM_IPHONES=(one two)
LOCK_STALE_SECS="$(sed -n 's/^LOCK_STALE_SECS="\${LOCK_STALE_SECS:-\([0-9]*\)}".*/\1/p' "$here/remote-test.sh")"
mini_bash() { bash -s; }
eval "$(take mini_state)"
mkdir -p "$tmp/rt/locks"
held() { rm -rf "$tmp/rt/locks"/*; local l; for l in "$@"; do mkdir "$tmp/rt/locks/$l.lock"; done; }
held;               check "no locks" "$(mini_state)" FREE
held one;           check "one iPhone held" "$(mini_state)" FREE
held build;         check "build lock held" "$(mini_state)" BUSY
held one two;       check "both iPhones held" "$(mini_state)" BUSY
held build one two; touch -t "$(date -v-16M +%Y%m%d%H%M.%S)" "$tmp/rt/locks"/*
check "only stale locks" "$(mini_state)" FREE

# --- the table
eval "$(take pick_this_mac)"
LOCAL_LOCK=lock; GUARD=numbers
log() { :; }
mini_state() { echo probed >>"$tmp/probes"; echo "$STATE"; }
local_lock() { [[ $LOCK_FREE == 1 ]] && HAVE=1; }
local_unlock() { HAVE=0; }
local_guard() { [[ $GUARD_OK == 1 ]]; }
route() { # route <what> <want: here|mini> <flag 0|1> <mini state> <lock free> <guard ok> [sim] [secrets]
  rm -rf "$tmp/.config" "$tmp/probes"; HAVE=0
  if (( $3 )); then mkdir -p "$tmp/.config/wukongmind"; touch "$tmp/.config/wukongmind/use-this-mac"; fi
  STATE="$4" LOCK_FREE="$5" GUARD_OK="$6" SIM="${7:-iphone}"
  SECRET_NAMES=(); [[ -z "${8:-}" ]] || SECRET_NAMES=("$8")
  local got=mini; pick_this_mac && got=here
  check "$1" "$got" "$2"
  # only a run on this Mac keeps the lock
  [[ $got == here || $HAVE == 0 ]] || { echo "FAIL: $1 kept the local lock"; fail=1; }
}
route "no flag file"              mini 0 BUSY 1 1
route "mini free"                 mini 1 FREE 1 1
route "mini busy"                 here 1 BUSY 1 1
route "mini busy, lock taken"     mini 1 BUSY 0 1
route "mini busy, guard fails"    mini 1 BUSY 1 0
route "mini probe failed"         mini 1 ""   1 1
for sim in ipad ipad-13 iphone-69 16A99B26-BFFC-49B4-B068-EA0FE058AFA5; do
  route "--sim $sim"              mini 1 BUSY 1 1 "$sim"
done
route "--secret"                  mini 1 BUSY 1 1 iphone SOME_KEY
[[ ! -e "$tmp/probes" ]] || { echo "FAIL: an ineligible run probed the mini"; fail=1; }
(( fail )) || echo ok
exit $fail
