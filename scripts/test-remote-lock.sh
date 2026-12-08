#!/usr/bin/env bash
# Checks the lock takeover rule of remote-test.sh against a temp lock dir (not the mini):
# a lock last touched 16 minutes ago is STALE, one touched 4 minutes ago is HELD.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp"
REMOTE_BASE="rt"; WT_NAME="test"
LOCK_STALE_SECS="$(sed -n 's/^LOCK_STALE_SECS="\${LOCK_STALE_SECS:-\([0-9]*\)}".*/\1/p' "$here/remote-test.sh")"
mini_bash() { bash -s; }
eval "$(sed -n '/^try_lock_remote() {/,/^}/p' "$here/remote-test.sh")"
mkdir -p "$tmp/rt/locks"
fail=0
check() { # name minutes-old expected
  mkdir -p "$tmp/rt/locks/$1.lock"; echo "task: x" >"$tmp/rt/locks/$1.lock/owner"
  touch -t "$(date -v-"$2"M +%Y%m%d%H%M.%S)" "$tmp/rt/locks/$1.lock"
  got="$(try_lock_remote "$1" tok x cmd | head -1)"
  echo "$1 (${2} min old, stale after ${LOCK_STALE_SECS}s): $got"
  [[ "$got" == "$3"* ]] || { echo "FAIL: expected $3"; fail=1; }
}
check old 16 STALE
check live 4 HELD
exit $fail
