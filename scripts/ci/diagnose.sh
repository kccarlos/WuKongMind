#!/usr/bin/env bash
set -uo pipefail
n=$1; shift
only=(); for t in "$@"; do only+=("-only-testing:WukongMindUITests/$t"); done
start=$(date '+%Y-%m-%d %H:%M:%S')
xcodebuild test-without-building -xctestrun DerivedData/Build/Products/*.xctestrun -destination "$DESTINATION" \
  "${only[@]}" -parallel-testing-enabled NO -resultBundlePath "R-$n.xcresult" 2>&1 | perl -MPOSIX -ne '$|=1; print strftime("%H:%M:%S ", localtime), $_' > "t-$n.log"
uptime
echo "##[group]results"; grep -E "Test Case|error:" "t-$n.log" | cut -c1-300; echo "##[endgroup]"
echo "##[group]download test"; sed -n "/DownloadsUITests testDownload.*started/,\$p" "t-$n.log" | cut -c1-260 | grep -v "debug description\|DIAGTREE" | head -200; echo "##[endgroup]"
udid=${DESTINATION##*id=}
xcrun simctl spawn "$udid" log show --start "$start" --info --debug --style compact --predicate 'process == "WukongMind" OR process BEGINSWITH "com.apple.WebKit"' > "app-$n.log" 2>/dev/null
wc -l "app-$n.log"
echo "##[group]DIAGTREE"; grep -E "DIAGTREE|DIAGSRV|DIAGTAP" "t-$n.log" | cut -c1-260 | tail -230; echo "##[endgroup]"
echo "##[group]net errors"; grep -v xctest "app-$n.log" | grep -i "report.txt\|provisional\|didFail" | cut -c1-300 | tail -60; echo "##[endgroup]"
echo "##[group]DIAGDL"; grep "DIAGDL" "app-$n.log" | cut -c1-400 | head -80; echo "##[endgroup]"
echo "##[group]WebKit download"; grep -v "xctest" "app-$n.log" | grep -i "download" | grep -v DIAGDL | cut -c1-300 | tail -80; echo "##[endgroup]"
exit 0
