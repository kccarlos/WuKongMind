#!/usr/bin/env bash
# What keeps the machine busy once a simulator has booted: threads that want a CPU by process, new processes, crashes.
set -uo pipefail
udid=$1
snap() {
  echo "##[group]$1: $(uptime)"
  echo "-- threads in state R by process (count, command)"
  ps -axM -o stat=,pid=,comm= 2>/dev/null | awk '{print}' | head -0
  ps -axM 2>/dev/null | awk 'NR>1{ if ($1 ~ /^[a-z_]/) {cmd=$0; sub(/^.*[0-9]:[0-9.]+ +/,"",cmd)} for(i=1;i<=NF;i++) if ($i ~ /^[RUSIT][<>+sNEWX]*$/) {if ($i ~ /^R/) r[cmd]++; if ($i ~ /^U/) u[cmd]++; break} } END{for(c in r) print r[c], "R", c; for(c in u) print u[c], "U", c}' | sed 's#/.*RuntimeRoot#SIM:#' | sort -rn | head -25 | cut -c1-190
  echo "-- CPU by process name (sum of %CPU, count)"
  ps -Axo %cpu=,comm= | sed 's#/.*RuntimeRoot#SIM:#' | awk '{c=$1; $1=""; s[$0]+=c; n[$0]++} END{for(k in s) printf "%.1f %d%s\n", s[k], n[k], k}' | sort -rn | head -20 | cut -c1-190
  echo "-- processes: $(ps -Ax | wc -l), simulator's: $(ps -Axo comm= | grep -c RuntimeRoot)"
  echo "-- youngest simulator processes"; ps -Axo etime=,comm= | grep RuntimeRoot | sort | head -15 | sed 's#/[^ ]*RuntimeRoot#SIM:#' | cut -c1-150
  echo "-- crash reports"; ls "$HOME/Library/Logs/DiagnosticReports" /Library/Logs/DiagnosticReports 2>/dev/null | sed 's/-20[0-9-]*.*//' | sort | uniq -c | sort -rn | head -15
  vm_stat | head -12 | tr '\n' ';'; echo; sysctl -n vm.swapusage hw.ncpu | tr '\n' ' '; echo
  echo "##[endgroup]"
}
snap "before boot"
xcrun simctl bootstatus "$udid" -b | tail -3
for m in 0 2 5 9 13; do [ $m = 0 ] || sleep $(( (m-last)*60 )); last=$m; snap "$m min after boot"; done
echo "##[group]services launchd_sim restarts"; xcrun simctl spawn "$udid" launchctl list | awk '$2!=0' | head -60; echo "##[endgroup]"
echo "##[group]newest crash report"; f=$(ls -t "$HOME"/Library/Logs/DiagnosticReports/*.ips 2>/dev/null | head -1); [ -n "$f" ] && { echo "$f"; head -c 3500 "$f"; }; echo "##[endgroup]"
xcrun simctl spawn "$udid" log show --last 5m --style compact --predicate 'process == "launchd_sim" OR (process == "launchd" AND eventMessage CONTAINS "exited")' 2>/dev/null | cut -c1-220 | tail -60
exit 0
