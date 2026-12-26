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
xcrun simctl spawn "$udid" log show --start "$start" --info --debug --style compact --predicate 'process == "WukongMind" OR process BEGINSWITH "com.apple.WebKit" OR process == "runningboardd" AND eventMessage CONTAINS "WebKit.Networking"' > "app-$n.log" 2>/dev/null
wc -l "app-$n.log"
echo "##[group]DIAGTREE"; grep -E "DIAGTREE|DIAGSRV|DIAGTAP" "t-$n.log" | cut -c1-260 | tail -230; echo "##[endgroup]"
echo "##[group]net errors"; grep -v xctest "app-$n.log" | grep -i "report.txt\|provisional\|didFail" | cut -c1-300 | tail -60; echo "##[endgroup]"
for at in $(grep "DIAGDL response /report.txt" "app-$n.log" | cut -c12-19 | sort -u | head -2); do
  echo "##[group]everything WebKit said from $at on"
  awk -v at="$at" 'BEGIN{split(at,a,":");s=a[1]*3600+a[2]*60+a[3]} /^2026-/{split(substr($2,1,8),b,":");t=b[1]*3600+b[2]*60+b[3];on=(t>=s-1&&t<=s+4)} on' "app-$n.log" | grep -E "WebKit|DIAGDL|CFNetwork|sandbox|assertion" | grep -v "xctest\|XC_kAX\|AX element" | cut -c12-330 | head -260
  echo "##[endgroup]"
done
ps aux | grep -i "WebKit.Networking\|WukongMind.app" | grep -v grep | cut -c1-200
echo "##[group]DIAGDL"; grep "DIAGDL" "app-$n.log" | cut -c1-400 | head -80; echo "##[endgroup]"
echo "##[group]WebKit download"; grep -v "xctest" "app-$n.log" | grep -i "download" | grep -v DIAGDL | cut -c1-300 | tail -80; echo "##[endgroup]"
exit 0
