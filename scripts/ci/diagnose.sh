#!/usr/bin/env bash
set -uo pipefail
n=$1; shift
udid=${DESTINATION##*id=}
only=(); for t in "$@"; do only+=("-only-testing:WukongMindUITests/$t"); done
xcrun simctl spawn "$udid" log stream --level debug --style compact --predicate '(process == "WukongMind" OR process BEGINSWITH "com.apple.WebKit") AND (subsystem == "diag" OR subsystem == "com.apple.WebKit") OR process CONTAINS[c] "SafeBrowsing"' > "app-$n.log" 2>&1 &
stream=$!
xcodebuild test-without-building -xctestrun DerivedData/Build/Products/*.xctestrun -destination "$DESTINATION" \
  "${only[@]}" -parallel-testing-enabled NO -resultBundlePath "R-$n.xcresult" 2>&1 | perl -MPOSIX -ne '$|=1; print strftime("%H:%M:%S ", localtime), $_' > "t-$n.log"
kill $stream; uptime; wc -l "app-$n.log"
echo "##[group]results"; grep -E "Test Case|error:|DIAGSRV|DIAGTAP" "t-$n.log" | cut -c1-300; echo "##[endgroup]"
echo "##[group]Fraud check"; grep -i "SafeBrows\|fraud" "app-$n.log" | cut -c1-300 | head -40; echo "##[endgroup]"
echo "##[group]DIAGDL"; grep "DIAGDL" "app-$n.log" | cut -c1-400 | tail -40; echo "##[endgroup]"
at=$(grep -n "DIAGDL response /report.txt" "app-$n.log" | head -1 | cut -d: -f1)
if [ -n "$at" ]; then
  echo "##[group]WebKit around the first response"
  sed -n "$((at>150?at-150:1)),$((at+150))p" "app-$n.log" | grep -v "PerformanceLogging\|ViewGestures\|:Layers\|GPU" | cut -c1-420
  echo "##[endgroup]"
fi
exit 0
