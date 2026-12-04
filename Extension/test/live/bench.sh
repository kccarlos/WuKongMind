#!/usr/bin/env bash
# Live-bridge bench runner. See test/live/README.md.
#   bench.sh init <root> <scenario[:off]>...   one run directory per scenario (":off" hides loop notes)
#   bench.sh step <root|run-dir>               advance every unfinished run (or one run) by one model turn
#   bench.sh summary <root>                    pass/fail table
set -euo pipefail
cd "$(dirname "$0")/../.."
cmd=${1:?command}; root=${2:?root}; shift 2
case "$cmd" in
  init)
    for spec in "$@"; do
      id=${spec%%:*}; notes=on; [[ $spec == *:off ]] && notes=off
      mkdir -p "$root/$id-$notes" && printf '%s %s\n' "$id" "$notes" > "$root/$id-$notes/run.conf"
    done ;;
  step)
    dirs=("$root"/*/); [[ -f $root/run.conf ]] && dirs=("$root/")
    for dir in "${dirs[@]}"; do
      dir=${dir%/}
      if [[ -f $dir/result.json ]] && grep -q '"waiting": false' "$dir/result.json"; then continue; fi
      read -r id notes < "$dir/run.conf"
      BRIDGE_DIR=$dir BRIDGE_SCENARIO=$id BRIDGE_NOTES=$notes pnpm exec vitest run test/unit/live-bridge.test.ts > "$dir/vitest.log" 2>&1 &
    done
    wait
    for dir in "${dirs[@]}"; do
      dir=${dir%/}
      node -e 'const r=require(process.argv[1]); console.log(r.waiting ? `WAIT ${process.argv[2]}/request-${r.nextTurn}.json -> ${process.argv[2]}/turn-${r.nextTurn}.json` : `DONE ${process.argv[2]} ${r.status}`)' "$(realpath "$dir/result.json")" "$dir"
    done ;;
  summary)
    node -e '
      const fs = require("fs"), path = require("path");
      for (const d of fs.readdirSync(process.argv[1]).sort()) {
        const f = path.join(process.argv[1], d, "result.json");
        if (!fs.existsSync(f)) continue;
        const r = JSON.parse(fs.readFileSync(f, "utf8"));
        if (r.waiting) { console.log(`${d}: still running (turn ${r.nextTurn})`); continue; }
        const passed = r.checks.filter(c => c.pass).length;
        console.log(`${d}: ${passed}/${r.checks.length} ${r.status} steps=${r.steps}` + r.checks.filter(c => !c.pass).map(c => `\n    FAIL ${c.name}`).join(""));
      }' "$root" ;;
  *) echo "unknown command $cmd" >&2; exit 2 ;;
esac
