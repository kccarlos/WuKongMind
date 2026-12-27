#!/usr/bin/env bash
set -uo pipefail
n=$1; shift
udid=${DESTINATION##*id=}
only=(); for t in "$@"; do only+=("-only-testing:WukongMindUITests/$t"); done
xcrun simctl spawn "$udid" log stream --level default --style compact --predicate 'process == "WukongMind"' > "app-$n.log" 2>&1 &
stream=$!
mkdir -p samples
( while :; do
    pid=$(pgrep -x WukongMind | tail -1)
    [ -n "$pid" ] && sample "$pid" 2 -mayDie -file "samples/$(date +%H%M%S).txt" >/dev/null 2>&1
    sleep 6
  done ) &
sampler=$!
xcodebuild test-without-building -xctestrun DerivedData/Build/Products/*.xctestrun -destination "$DESTINATION" \
  "${only[@]}" -parallel-testing-enabled NO -resultBundlePath "R-$n.xcresult" 2>&1 | perl -MPOSIX -ne '$|=1; print strftime("%H:%M:%S ", localtime), $_' > "t-$n.log"
kill $sampler $stream; uptime
echo "##[group]results"; grep -E "Test Case|error:" "t-$n.log" | cut -c1-300; echo "##[endgroup]"
echo "##[group]test log"; grep -E "  t = " "t-$n.log" | cut -c1-200 | head -400; echo "##[endgroup]"
echo "##[group]main thread, what it waits on (time, samples, deepest frames)"
for f in samples/*.txt; do
  echo "== ${f#samples/}"
  # The main thread's call graph: keep the heaviest path only.
  awk '/^Call graph:/{g=1;next} g&&/Thread_/{t++; if(t>1) exit} g&&t==1{print}' "$f" | awk '{match($0,/[0-9]+/); print RSTART, $0}' | awk 'BEGIN{last=0}{if($1>last){last=$1; $1=""; print}}' | tail -28 | cut -c1-170
done | head -3000
echo "##[endgroup]"
echo "##[group]app log around keyboards"; grep -iE "keyboard|TextInput|hang|timed out|RTI|autocorrect|prediction" "app-$n.log" | cut -c1-260 | head -200; echo "##[endgroup]"
exit 0
