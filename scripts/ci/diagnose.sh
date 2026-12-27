#!/usr/bin/env bash
set -uo pipefail
n=$1; shift
udid=${DESTINATION##*id=}
only=(); for t in "$@"; do only+=("-only-testing:WukongMindUITests/$t"); done
xcrun simctl spawn "$udid" log stream --level default --style compact --predicate 'process == "WukongMind"' > "app-$n.log" 2>&1 &
stream=$!
( while :; do date +%H:%M:%S; uptime; ps -Aro %cpu,%mem,etime,comm | head -14 | cut -c1-150; sleep 10; done > ps.log 2>&1 ) &
sampler=$!
xcodebuild test-without-building -xctestrun DerivedData/Build/Products/*.xctestrun -destination "$DESTINATION" \
  "${only[@]}" -parallel-testing-enabled NO -resultBundlePath "R-$n.xcresult" 2>&1 | perl -MPOSIX -ne '$|=1; print strftime("%H:%M:%S ", localtime), $_' > "t-$n.log"
kill $sampler $stream; uptime
echo "##[group]results"; grep -E "Test Case|error:" "t-$n.log" | cut -c1-300; echo "##[endgroup]"
echo "##[group]test log"; grep -E "  t = " "t-$n.log" | cut -c1-200 | head -400; echo "##[endgroup]"
echo "##[group]main thread quiet for 2 s or more"; python3 scripts/ci/gaps.py "app-$n.log" | head -700; echo "##[endgroup]"
echo "##[group]busiest processes"; head -500 ps.log; echo "##[endgroup]"
exit 0
