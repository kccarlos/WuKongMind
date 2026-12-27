#!/bin/bash
# Builds the app on a Grok Build cloud Mac and runs the tests listed in scripts/cloud-tests.txt.
# Run through scripts/cloud-mac.sh (skill grok-cloud-mac). Needs $OUT.
# Exit 0: every test passed. 1: a test or the build failed. 70: machine fault, not a test result.
# No retries. Lines the list may hold besides tests:
#   # device: iPad       run on an iPad (default: iPhone)
#   # suite: ui           run a whole CI shard (ui or unit) instead of a list
#   # iterations: 5      run each test that often; one failure fails the run
set -u
: "${OUT:?set OUT}"
cd "$(dirname "$0")/.." || exit 70
mkdir -p "$OUT/shots"
DD=$HOME/dd-wukong   # outside the checkout, so a warm machine keeps its build
fault() { echo "MACHINE FAULT: $*"; exit 70; }
T0=$(date +%s)

echo "commit $(git rev-parse HEAD) host $(scutil --get LocalHostName 2> /dev/null)"
xcodebuild -version | tr '\n' ' ' || fault "no xcodebuild"; echo

if ! ruby -e 'require "xcodeproj"' 2> /dev/null; then
  gem install --user-install --no-document xcodeproj > "$OUT/gem.log" 2>&1 || { tail -5 "$OUT/gem.log"; fault "gem install xcodeproj failed"; }
fi
ruby scripts/generate_project.rb > "$OUT/generate.log" 2>&1 || { tail -15 "$OUT/generate.log"; echo "generate_project.rb failed"; exit 1; }

# Some machines come with a runtime that runs only iPhone Duo.
if ! xcrun simctl list -j runtimes | grep -q '"iPhone 18 Pro"'; then
  D0=$(date +%s)
  xcodebuild -downloadPlatform iOS -buildVersion 27.0 > "$OUT/runtime.log" 2>&1 || { tr '\r' '\n' < "$OUT/runtime.log" | tail -3; fault "no iOS 27.0 runtime"; }
  echo "iOS 27.0 runtime fetched in $(($(date +%s) - D0)) s"
fi
# Prints the UDID of an iPhone 18 Pro on the newest iOS runtime, making one if there is none.
LIST=scripts/cloud-tests.txt
ITER=$(sed -n 's/^# iterations: *//p' "$LIST" | head -1)
grep -q '^# device: iPad' "$LIST" && export SIM_MODELS="iPad Pro 11-inch (M5)|iPad Air 11-inch (M4)|iPad Pro 11-inch (M4)"
UDID=$(python3 -I - 2> "$OUT/sim.log" <<'PY'
import json, subprocess, sys
def sim(*a):
    return subprocess.check_output(["xcrun", "simctl", *a], text=True)
runtimes = [r for r in json.loads(sim("list", "-j", "runtimes"))["runtimes"]
            if r.get("isAvailable") and "SimRuntime.iOS-" in r["identifier"]]
# Newest runtime first; the first wanted model that runs on it. Names in order of wish.
import os
want = os.environ.get("SIM_MODELS", "iPhone 18 Pro|iPhone 17 Pro|iPhone 16 Pro|iPhone 17").split("|")
listed = json.loads(sim("list", "-j", "devices", "available"))["devices"]
for r in sorted(runtimes, key=lambda r: tuple(int(x) for x in r["version"].split(".")), reverse=True):
    types = {t["name"]: t["identifier"] for t in r.get("supportedDeviceTypes", [])}
    print("iOS", r["version"], "runs:", ", ".join(types), file=sys.stderr)
    have = {d["name"]: d["udid"] for d in listed.get(r["identifier"], [])}
    udid = None
    for name in want:
        if name in have:
            udid = have[name]
        elif name in types:
            try:
                udid = sim("create", name, types[name], r["identifier"]).strip()
            except subprocess.CalledProcessError:
                print("cannot make", name, file=sys.stderr)
        if udid:
            break
    if udid:
        print("simulator " + name + ", iOS " + r["version"] + ", " + udid, file=sys.stderr)
        print(udid)
        break
else:
    sys.exit("no wanted model on any runtime")
PY
) || { cat "$OUT/sim.log"; fault "no usable simulator"; }
cat "$OUT/sim.log"

# Other running simulators use up the machine's process limit ("Unable to spawn process").
xcrun simctl list -j devices booted | python3 -I -c 'import json,sys
for d in sum(json.load(sys.stdin)["devices"].values(), []): print(d["udid"])' | grep -vF "$UDID" | while read -r other; do
  xcrun simctl shutdown "$other" >> "$OUT/sim.log" 2>&1
done
booted() { xcrun simctl list devices | grep -F "$UDID" | grep -q '(Booted)'; }
for _ in 1 2; do
  booted && break
  xcrun simctl boot "$UDID" >> "$OUT/sim.log" 2>&1
  xcrun simctl bootstatus "$UDID" -b >> "$OUT/sim.log" 2>&1
done
booted || { tail -5 "$OUT/sim.log"; fault "simulator does not stay booted"; }
xcrun simctl ui "$UDID" content_size large || fault "cannot set the content size"
# A simulator that has once seen a hardware keyboard keeps the software one below the screen.
xcrun simctl spawn "$UDID" defaults write com.apple.keyboard.preferences AutomaticMinimizationEnabled -bool false || fault "cannot switch the software keyboard on"

ONLY=()
while IFS= read -r t || [ -n "$t" ]; do
  case "$t" in ''|'#'*) ;; *) ONLY+=("-only-testing:$t") ;; esac
done < "$LIST"
# "# suite: ui" or "# suite: unit": that whole CI shard.
SUITE=$(sed -n 's/^# suite: *//p' "$LIST" | head -1)
if [ -n "$SUITE" ]; then
  while IFS= read -r t; do ONLY+=("$t"); done < <(scripts/ci/run-tests.sh "$SUITE" --print | grep -v allowance)
fi
[ ${#ONLY[@]} -gt 0 ] || { echo "scripts/cloud-tests.txt is empty"; exit 1; }

COMMON=(-project WukongMind.xcodeproj -scheme WukongMind -destination "platform=iOS Simulator,id=$UDID"
  -derivedDataPath "$DD" CODE_SIGNING_ALLOWED=NO)
echo "building"
if ! xcodebuild build-for-testing "${COMMON[@]}" > "$OUT/build.log" 2>&1; then
  gzip -kf "$OUT/build.log"
  grep -E '(error:|BUILD FAILED)' "$OUT/build.log" | sort -u | head -30 | cut -c1-300
  grep -qE 'CoreSimulator|No space left|Unable to find a destination|Unable to spawn process' "$OUT/build.log" && ! grep -q '\.swift:[0-9]*:[0-9]*: error:' "$OUT/build.log" && fault "build could not run"
  echo "BUILD FAILED after $(($(date +%s) - T0)) s"; exit 1
fi
T1=$(date +%s)
echo "build ok in $((T1 - T0)) s; testing"
booted || fault "simulator shut down during the build"

RESULT="$OUT/tests.xcresult"
rm -rf "$RESULT"
xcodebuild test-without-building "${COMMON[@]}" "${ONLY[@]}" ${ITER:+-test-iterations $ITER} -parallel-testing-enabled NO \
  -test-timeouts-enabled YES -maximum-test-execution-time-allowance 600 \
  -resultBundlePath "$RESULT" > "$OUT/test.log" 2>&1
CODE=$?
T2=$(date +%s)

xcrun xcresulttool get test-results summary --path "$RESULT" > "$OUT/summary.json" 2> "$OUT/xcresult.log"
xcrun xcresulttool get test-results tests --path "$RESULT" > "$OUT/tests.json" 2>> "$OUT/xcresult.log"
xcrun xcresulttool export attachments --path "$RESULT" --output-path "$OUT/attachments" >> "$OUT/xcresult.log" 2>&1
python3 -I - "$OUT" <<'PY'
import json, os, re, shutil, sys
out = sys.argv[1]
try:
    s = json.load(open(out + "/summary.json"))
    tree = json.load(open(out + "/tests.json"))
except Exception as e:
    print("no readable result bundle:", e)
    sys.exit(70)
print("total %s passed %s failed %s skipped %s expected-failures %s" % tuple(
    s.get(k, 0) for k in ("totalTestCount", "passedTests", "failedTests", "skippedTests", "expectedFailures")))
def walk(n, kind):
    if n.get("nodeType") == kind:
        yield n
    for c in n.get("children", []):
        yield from walk(c, kind)
failed, skipped, times = [], [], []
for root in tree.get("testNodes", []):
    for case in walk(root, "Test Case"):
        name = case.get("nodeIdentifier") or case.get("name")
        times.append("%s\t%s\t%s" % (case.get("result"), case.get("duration", "?"), name))
        if case.get("result") == "Failed":
            failed.append((name, [m.get("name", "") for m in walk(case, "Failure Message")]))
        if case.get("result") == "Skipped":
            skipped.append(name)
open(out + "/results.tsv", "w").write("\n".join(times) + "\n")
open(out + "/failures.txt", "w").write("".join("%s\n  %s\n" % (n, "\n  ".join(m)) for n, m in failed))
for n, msgs in failed:
    print("FAIL", n)
    for m in msgs[:3]:
        print("    " + " ".join(m.split())[:300])
if not failed:
    for f in s.get("testFailures", []):
        print("FAIL", f.get("testIdentifierString") or f.get("testName"), "|", " ".join(f.get("failureText", "").split())[:300])
for n in skipped:
    print("SKIP", n)
# Screenshots and other attachments under readable names.
try:
    for t in json.load(open(out + "/attachments/manifest.json")):
        test = re.sub(r"[^A-Za-z0-9_-]+", "_", t.get("testIdentifier", "test"))
        for a in t.get("attachments", []):
            name = a.get("suggestedHumanReadableName") or a["exportedFileName"]
            if name.lower().endswith((".png", ".jpg", ".jpeg", ".heic")):
                shutil.copy(out + "/attachments/" + a["exportedFileName"], out + "/shots/" + test + "-" + name)
except Exception as e:
    print("no attachments:", e)
print("screenshots:", len(os.listdir(out + "/shots")))
if not s.get("totalTestCount"):
    sys.exit(70)
PY
PARSED=$?

# Only plain files in $OUT come back from the machine.
gzip -kf "$OUT/build.log" "$OUT/test.log"
(cd "$OUT" && zip -qr shots.zip shots; zip -qr xcresult.zip tests.xcresult)
[ ! -f "$OUT/xcresult.zip" ] || [ "$(stat -f %z "$OUT/xcresult.zip")" -lt 300000000 ] || { echo "xcresult.zip too large, left on the machine"; mv "$OUT/xcresult.zip" "$HOME/xcresult-last.zip"; }
rm -f "$OUT/build.log" "$OUT/test.log"
echo "xcodebuild exit $CODE; build $((T1 - T0)) s, test $((T2 - T1)) s"

[ $PARSED -eq 0 ] || fault "no test ran or no result (see test.log)"
if [ $CODE -ne 0 ]; then
  gunzip -c "$OUT/test.log.gz" | grep -E 'Lost (pending )?connection to the test runner|did not return a process handle|Test runner (never began|hung)|Early unexpected exit' | head -3 | cut -c1-300
  exit 1
fi
grep -q '^Failed' "$OUT/results.tsv" && exit 1
exit 0
