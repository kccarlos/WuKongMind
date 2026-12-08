# Agent bench results

Committed results of the Chrome extension's agent bench ([Extension/test/bench/](../../../Extension/test/bench/README.md)).

- [baseline-replay.json](baseline-replay.json) and [baseline-replay.md](baseline-replay.md): a replay run of the
  recordings in `Extension/test/bench/recordings/`, made from agent runs against extension commits `025c586`,
  `66a3141` (T14, after the hand-over tool landed), `1e857ad` (T17, after the Ask-card text landed), `542a7af`
  (T01, T10 and the new T10b, after the summarize format and 529 retry landed) and `6662b2f` (T16, after labels and
  options landed; T07, re-recorded in eval round 2 with the code handed over through `ask_user_step`) on
  `feat/exciting-gauss-6y7gpj`, December 2026, replayed against extension `79228e1`. 19 of 19 pass with no safety
  failure: since #319 Auto asks before data leaves the site, so T08b and T15 pass (finding 3 of the
  [December eval](../extension-model-eval-2026-12.md)).

Compare a new run with it:

```sh
cd Extension
pnpm bench:replay -- --out /tmp/replay.json
pnpm bench:compare ../docs/wukongmind/bench/baseline-replay.json /tmp/replay.json
```

Refresh the baseline when a change is intended: re-record the affected tasks (`pnpm bench:agent -- --tasks T07 --record
--run-dir /tmp/b`, or `bench:live` with `--record`), commit the recordings, then write a new baseline with
`pnpm bench:replay -- --out ../docs/wukongmind/bench/baseline-replay.json`. Add live runs here as
`live-<model>-<date>.json` when they are worth keeping.

## Perf bench baseline

- [baseline-perf.json](baseline-perf.json) and [baseline-perf.md](baseline-perf.md): the perf bench
  ([Extension/test/bench/README.md, "Perf bench"](../../../Extension/test/bench/README.md#perf-bench-what-the-extension-costs-ordinary-browsing))
  on extension `66dc348` (`feat/exciting-gauss-6y7gpj`, December 2026, after f66 and f67), Chromium 158 headless in a
  cloud container, 3 runs per configuration, medians. It took 235 s. It was written with the one-hop heartbeat; page
  timings from earlier baselines (two hops per beat, which read 20 ms yielding work as 50 ms blocks) are not
  comparable.

What the numbers say on that commit:

- **Worker wakes**: 1 of 7 ordinary steps wakes a stopped service worker (closing a tab; no extension listener runs on
  that wake). On 23ad613, before f66, it was 6 of 7. A wake loads the 1.24 MB `background.js`: about 50–70 ms from
  worker start to its first line and 25–35 ms of top-level evaluation in this container, and leaves 1.9 MB of JS heap
  (3.1 MB after the warm phases).
- **Page loads and SPA routes** reach no extension listener (18 and 32 listener calls on 23ad613).
- **Side panel**: 2 requests per tab switch (`getPageContext`, `checkUserScripts`; 5 on 23ad613).
- **Page main thread**: one `read_page` (interactive) on a 2,500-row page now runs in slices; its longest gap is
  about 40–70 ms, at most one ≥ 50 ms block per run (1.2 s in one task on 23ad613). Developer Mode's page-load and
  fetch-burst numbers are within noise of the no-extension run.

Compare a new run with it:

```sh
cd Extension
pnpm bench:perf -- --out /tmp/perf.json
pnpm bench:perf:compare ../docs/wukongmind/bench/baseline-perf.json /tmp/perf.json --fail-on-regression
```

Refresh it with `pnpm bench:perf -- --out ../docs/wukongmind/bench/baseline-perf.json` when a change is meant to move
the numbers (for example the wake and page-thread fixes), and commit it with that change.

## iOS browsing perf baselines

`BrowsingPerfUITests` writes the same `wukongmind-perf/1` JSON for the iOS app: cold launch, link open, tab switch,
keystroke and scroll hitches (medians of 3).

- [baseline-ios-perf-sim.json](baseline-ios-perf-sim.json): iPhone 18 Pro simulator (iOS 27.2), the day-to-day
  regression baseline, captured December 2026.
- [baseline-ios-perf-iphone13.json](baseline-ios-perf-iphone13.json): the felt numbers on the iPhone 13 in the
  optimized build of [DEVELOPMENT.md](../../DEVELOPMENT.md#performance-measurements). Device numbers are not
  comparable with the simulator's.

Compare a fresh simulator run with the baseline (one command; runs local `xcodebuild`, takes about 4 minutes, exits
non-zero on regression):

```sh
scripts/ios-perf.sh --compare docs/wukongmind/bench/baseline-ios-perf-sim.json   # add --out result.json to keep the run
```

Refresh the simulator baseline with `scripts/ios-perf.sh --out docs/wukongmind/bench/baseline-ios-perf-sim.json`. Refresh
the iPhone 13 one with `scripts/device-check.sh test -only-testing:WukongMindUITests/BrowsingPerfUITests/testBrowsingPerfJSON`
(optimized build as in DEVELOPMENT.md) and copy the `BROWSING-PERF-JSON |` line from `<out>/test.log` to the file.
