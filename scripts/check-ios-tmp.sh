#!/bin/bash
# Temporary (not for merging): unit tests + PR UI smoke on a Grok cloud Mac.
cd "$(dirname "$0")/.." || exit 70
xcodebuild -version | tr '\n' ' '; echo
export SIM_PREFER="iPhone 17 Pro,iPhone 18 Pro,iPhone 17,iPhone Air" SIM_EXCLUDE="iPhone Duo"
dest=$(scripts/ci/pick-simulator.sh 2>"$OUT/sim.txt")
if [ -z "$dest" ]; then
  xcodebuild -downloadPlatform iOS -buildVersion 27.0 > "$OUT/runtime.txt" 2>&1
  rt=$(xcrun simctl list -j runtimes | python3 -c 'import json,sys;print([r["identifier"] for r in json.load(sys.stdin)["runtimes"] if r.get("isAvailable") and r["version"].startswith("27.0")][0])')
  xcrun simctl create "iPhone 18 Pro" "iPhone 18 Pro" "$rt" || exit 70
  dest=$(scripts/ci/pick-simulator.sh 2>"$OUT/sim.txt")
fi
[ -n "$dest" ] || exit 70
cat "$OUT/sim.txt"
udid=${dest##*id=}
xcrun simctl bootstatus "$udid" -b > /dev/null 2>&1 || exit 70
export DESTINATION="$dest"
OUT=test-products.zip scripts/ci/build-for-testing.sh > "$OUT/build-full.log" 2>&1 || { grep -E "error:|BUILD FAILED" build.log | head -30; exit 1; }
echo "build ok"
status=0
for shard in unit ui-smoke; do
  RESULT="$OUT/$shard.xcresult" LOG="$OUT/$shard.log" scripts/ci/run-tests.sh $shard > /dev/null 2>&1
  rc=$?; [ $rc = 0 ] || status=1
  echo "== $shard exit=$rc"
  grep -E "Executed [0-9]+ tests?|Test run with|\*\* TEST" "$OUT/$shard.log" | tail -6 | cut -c1-200
  grep -E "error: -\[|Test Case .* failed|✘ Test .* (failed|recorded)" "$OUT/$shard.log" | cut -c10-300 | sort | uniq -c | head -40
  rm -rf "$OUT/$shard.xcresult"; gzip -f "$OUT/$shard.log"
done
rm -f "$OUT/build-full.log" test-products.zip
exit $status
