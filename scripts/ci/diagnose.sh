#!/usr/bin/env bash
set -uo pipefail
n=$1
(while true; do echo "--- $(date +%T) $(uptime | sed 's/.*load/load/')"; top -l 2 -s 3 -n 8 -o cpu -stats pid,command,cpu,mem | tail -8; sleep 20; done) > "top-$n.txt" 2>&1 &
sampler=$!
start=$(date '+%Y-%m-%d %H:%M:%S')
xcodebuild test-without-building -xctestrun DerivedData/Build/Products/*.xctestrun -destination "$DESTINATION" \
  -only-testing:WukongMindUITests/DownloadsUITests -only-testing:WukongMindUITests/FindInPageUITests \
  -only-testing:WukongMindUITests/BrowseUITests \
  -only-testing:WukongMindUITests/BrowserTabsUITests/testFourthConcurrentRunShowsNoticeAndKeepsTheDraft \
  -parallel-testing-enabled NO -resultBundlePath "R-$n.xcresult" 2>&1 | perl -MPOSIX -ne '$|=1; print strftime("%H:%M:%S ", localtime), $_' > "t-$n.log"
kill $sampler
echo "##[group]test log"; grep -v "^........ *$" "t-$n.log" | cut -c1-240 | head -900; echo "##[endgroup]"
echo "##[group]top"; cat "top-$n.txt"; echo "##[endgroup]"
udid=${DESTINATION##*id=}
xcrun simctl spawn "$udid" log show --start "$start" --info --debug --style compact --predicate 'process == "WukongMind"' > "app-$n.log" 2>/dev/null
wc -l "app-$n.log"
echo "##[group]app log: downloads"; grep -i "download" "app-$n.log" | cut -c1-260 | head -120; echo "##[endgroup]"
echo "##[group]app log: find"; grep -i "DIAGFIND\|findnavigator\|findinteraction\|UIFind\|_UIFind\|findsession" "app-$n.log" | cut -c1-260 | head -120; echo "##[endgroup]"
echo "##[group]app log: hangs"; grep -i "hang\|took .* seconds\|unresponsive" "app-$n.log" | cut -c1-260 | head -60; echo "##[endgroup]"
exit 0
