"""Where the app's main thread said nothing for 2 s or more, with the lines around it (args: log file)."""
import re, sys, datetime
rows = []
for line in open(sys.argv[1], errors='replace'):
    m = re.match(r'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}) +\S+ +WukongMind\[(\d+):([0-9a-f]+)\] (.*)', line)
    if m: rows.append((datetime.datetime.fromisoformat(m[1]), m[2], m[3], m[4][:230]))
pids = {}
for t, pid, tid, msg in rows:
    if 'com.apple.UIKit:EventDeferring' in msg and pid not in pids: pids[pid] = tid
for pid, tid in pids.items():
    main = [r for r in rows if r[1] == pid and r[2] == tid]
    print(f'== app {pid}, main thread {tid}: {len(main)} lines')
    for i in range(1, len(main)):
        gap = (main[i][0] - main[i-1][0]).total_seconds()
        if gap < 2: continue
        print(f'-- quiet {gap:.1f} s')
        for r in main[max(0, i-4):i]: print('   before', r[0].time(), r[3])
        for r in main[i:i+4]: print('   after ', r[0].time(), r[3])
        others = [r for r in rows if r[1] == pid and r[2] != tid and main[i-1][0] < r[0] < main[i][0]]
        for r in others[:6] + others[-4:]: print('      other thread', r[0].time(), r[3][:170])
