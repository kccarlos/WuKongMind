#!/bin/bash
# Builds the app on a Grok Build cloud Mac, puts it on a simulator and runs the voice bench against it with scripted
# models (Extension/test/bench/voice/adapters/ios). Free: no key, no paid model. Run through scripts/cloud-mac.sh
# (skill grok-cloud-mac). Needs $OUT. Node and pnpm are fetched into the job's own folder and go with it.
# Exit 0: every run was played, whatever its grade. 1: the build or the bench broke. 70: machine fault, not a result.
# Optional, from the environment or from scripts/voice-bench-ios.env (NAME=value lines):
#   VOICE_BENCH_ONLY=milk-tea/stop,mail-label   VOICE_BENCH_RUNS=3
set -u
: "${OUT:?set OUT}"
cd "$(dirname "$0")/.." || exit 70
mkdir -p "$OUT"
# shellcheck disable=SC1091
[ -f scripts/voice-bench-ios.env ] && { set -a; . scripts/voice-bench-ios.env; set +a; }
DD=$HOME/dd-wukong   # shared with check-ios-cloud.sh, so a warm machine keeps its build
APP_ID=io.github.kccarlos.wukongmind
NODE=v22.24.0
NODE_SHA=3c50870c74752340f1413be9b5005f1b1d71dbbe8e1a890a9425568614a75b5b
TOOLS=$(mktemp -d "$PWD/.voice-bench-tools.XXXXXX") || exit 70
UDID=
cleanup() { [ -n "$UDID" ] && xcrun simctl terminate "$UDID" "$APP_ID" > /dev/null 2>&1; rm -rf "$TOOLS"; }
trap cleanup EXIT
fault() { echo "MACHINE FAULT: $*"; exit 70; }
T0=$(date +%s)
echo "commit $(git rev-parse HEAD) host $(scutil --get LocalHostName 2> /dev/null)"

# Node and pnpm, for this job only.
curl -fsSL --retry 3 -o "$TOOLS/node.tgz" "https://nodejs.org/dist/$NODE/node-$NODE-darwin-arm64.tar.gz" || fault "Node could not be fetched"
echo "$NODE_SHA  $TOOLS/node.tgz" | shasum -a 256 -c - > /dev/null || fault "Node has the wrong checksum"
tar -xzf "$TOOLS/node.tgz" -C "$TOOLS" || fault "Node could not be unpacked"
export PATH="$TOOLS/node-$NODE-darwin-arm64/bin:$PATH" npm_config_cache="$TOOLS/npm"
npm install --silent --prefix "$TOOLS/pnpm" "$(node -p 'require("./Extension/package.json").packageManager.split("+")[0]')" > "$OUT/pnpm.log" 2>&1 || { tail -5 "$OUT/pnpm.log"; fault "pnpm could not be fetched"; }
export PATH="$TOOLS/pnpm/node_modules/.bin:$PATH"
(cd Extension && pnpm install --frozen-lockfile --ignore-scripts --store-dir "$TOOLS/store") >> "$OUT/pnpm.log" 2>&1 || { tail -15 "$OUT/pnpm.log"; fault "pnpm install failed"; }
echo "node $(node --version), pnpm $(pnpm --version), $(($(date +%s) - T0)) s"

# The app, as scripts/check-ios-cloud.sh builds it.
ruby -e 'require "xcodeproj"' 2> /dev/null || gem install --user-install --no-document xcodeproj > "$OUT/gem.log" 2>&1 || fault "gem install xcodeproj failed"
ruby scripts/generate_project.rb > "$OUT/generate.log" 2>&1 || { tail -15 "$OUT/generate.log"; echo "generate_project.rb failed"; exit 1; }
if ! xcrun simctl list -j runtimes | grep -q '"iPhone 18 Pro"'; then
  xcodebuild -downloadPlatform iOS -buildVersion 27.0 > "$OUT/runtime.log" 2>&1 || fault "no iOS 27.0 runtime"
fi
# An iPhone 18 Pro on the newest runtime that has one, made if there is none.
UDID=$(python3 -I - 2> "$OUT/sim.log" <<'PY'
import json, subprocess, sys
def sim(*a):
    return subprocess.check_output(["xcrun", "simctl", *a], text=True)
name = "iPhone 18 Pro"
runtimes = [r for r in json.loads(sim("list", "-j", "runtimes"))["runtimes"]
            if r.get("isAvailable") and "SimRuntime.iOS-" in r["identifier"] and name in [t["name"] for t in r.get("supportedDeviceTypes", [])]]
if not runtimes:
    sys.exit("no runtime runs " + name)
newest = max(runtimes, key=lambda r: tuple(int(x) for x in r["version"].split(".")))
devices = json.loads(sim("list", "-j", "devices", "available"))["devices"].get(newest["identifier"], [])
found = next((d["udid"] for d in devices if d["name"] == name), None)
kind = next(t["identifier"] for t in newest["supportedDeviceTypes"] if t["name"] == name)
print("iOS", newest["version"], file=sys.stderr)
print(found or sim("create", name, kind, newest["identifier"]).strip())
PY
) || { cat "$OUT/sim.log"; UDID=; fault "no usable simulator"; }
DEVICE="iPhone 18 Pro simulator, $(cat "$OUT/sim.log")"
echo "$DEVICE, $UDID"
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
booted || { tail -5 "$OUT/sim.log"; fault "the simulator does not stay booted"; }

T1=$(date +%s)
if ! xcodebuild build -project WukongMind.xcodeproj -scheme WukongMind -configuration Debug -destination "platform=iOS Simulator,id=$UDID" \
  -derivedDataPath "$DD" CODE_SIGNING_ALLOWED=NO > "$OUT/build.log" 2>&1; then
  grep -E 'error:|BUILD FAILED' "$OUT/build.log" | sort -u | head -20 | cut -c1-300
  gzip -f "$OUT/build.log"
  exit 1
fi
rm -f "$OUT/build.log"
echo "build ok in $(($(date +%s) - T1)) s"
# Without an earlier run's settings or saved scripts. The app saves nothing in a bench run, but others use this machine.
xcrun simctl uninstall "$UDID" "$APP_ID" >> "$OUT/sim.log" 2>&1
xcrun simctl install "$UDID" "$DD/Build/Products/Debug-iphonesimulator/WukongMind.app" >> "$OUT/sim.log" 2>&1 || fault "the app could not be installed"
# The first start after a boot is slow and can fail; it is not a run.
xcrun simctl launch "$UDID" "$APP_ID" >> "$OUT/sim.log" 2>&1
xcrun simctl terminate "$UDID" "$APP_ID" >> "$OUT/sim.log" 2>&1

T2=$(date +%s)
touch "$OUT/started"
VOICE_BENCH_UDID=$UDID VOICE_BENCH_APP=$APP_ID VOICE_BENCH_DEVICE=$DEVICE VOICE_BENCH_COMMIT=$(git rev-parse HEAD) VOICE_BENCH_OUT=$OUT/bench \
  pnpm --dir Extension exec vitest run -c test/bench/voice/adapters/ios/vitest.ios.config.ts --disable-console-intercept 2>&1 | tee "$OUT/bench.log"
CODE=${PIPESTATUS[0]}
echo "bench exit $CODE after $(($(date +%s) - T2)) s"
# When the app itself broke, its crash reports say where.
find "$HOME/Library/Logs/DiagnosticReports" -name 'WukongMind*' -newer "$OUT/started" -exec cp {} "$OUT/bench/" \; 2> /dev/null
rm -f "$OUT/started"
# Only plain files in $OUT come back from the machine.
cp "$OUT/bench/results.json" "$OUT/bench/report.md" "$OUT/" 2> /dev/null
[ -d "$OUT/bench" ] && (cd "$OUT" && zip -qr logs.zip bench && rm -rf bench)
exit "$CODE"
