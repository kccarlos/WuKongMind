# shellcheck shell=bash disable=SC2034 # sourced by ios-perf.sh and remote-test.sh; they set UDID and DD
# The rules for running xcodebuild on this Mac: one build at a time (a plain mkdir lock: no token, no takeover),
# only when the Mac has room, and nothing left behind. kill -9 leaves the lock: remove it by hand.
LOCAL_LOCK=/tmp/wukongmind-local-xcodebuild.lock
HAVE_LOCK=0 BOOTED=0 UDID="" DD="" GUARD=""

local_lock() { mkdir "$LOCAL_LOCK" 2>/dev/null && HAVE_LOCK=1; }
local_unlock() { [ "$HAVE_LOCK" = 1 ] && rmdir "$LOCAL_LOCK"; HAVE_LOCK=0; }

# The owner's guard: load under 8, 25% memory free, 20 GB free. Sets GUARD to the numbers.
local_guard() {
  local free load disk
  free="$(memory_pressure | tail -1 | grep -oE '[0-9]+%' | tr -d %)"
  load="$(uptime | sed -E 's/.*load averages?: *([0-9]+).*/\1/')"
  disk="$(df -g / | awk 'NR==2 {print $4}')"
  GUARD="free memory ${free}%, load $load, ${disk} GB free"
  [ "${free:-0}" -ge 25 ] && [ "${load:-99}" -lt 8 ] && [ "${disk:-0}" -ge 20 ]
}

local_boot() { # boots $UDID unless it is up; only a simulator booted here is shut down later
  if ! xcrun simctl list devices | grep -F "$UDID" | grep -q Booted; then
    xcrun simctl boot "$UDID" && BOOTED=1
    xcrun simctl bootstatus "$UDID" -b >/dev/null 2>&1
  fi
}

local_cleanup() {
  [ "$BOOTED" = 1 ] && xcrun simctl shutdown "$UDID" 2>/dev/null
  BOOTED=0
  if [ -n "$DD" ]; then
    # compilers outlive a killed xcodebuild and would write DerivedData again: stop whatever still names it
    local _
    for _ in 1 2 3 4 5 6 7 8 9 10; do pkill -9 -f "$DD" || break; sleep 1; done
    rm -rf "$DD"
  fi
  local_unlock
}
