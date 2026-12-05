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
  on extension `23ad613` (`feat/exciting-gauss-6y7gpj`, December 2026), Chromium 158 headless in a cloud container,
  3 runs per configuration, medians. It took 223 s.

What the numbers say on that commit:

- **Worker wakes**: 6 of 7 ordinary steps wake a stopped service worker (navigate, reload, pushState, replaceState,
  new tab, close tab; only a tab switch without the side panel does not). Each wake loads the 1.18 MB `background.js`:
  about 47 ms from worker start to its first line and 22 ms of top-level evaluation, and leaves 1.8 MB of JS heap
  (2.95 MB after the warm phases). Navigations reach the worker as `tabs.onUpdated` (3 calls per page load), SPA route
  changes as `tabs.onUpdated` plus one `spaNavigated` message each, closing a tab as `tabs.onRemoved`.
- **Side panel**: 5 requests per tab switch (`getPageContext`, `listScripts`, `listMenuCommands`, `checkUserScripts`,
  `getPageSelection`).
- **Page main thread**: one `read_page` (interactive) on a 2,500-row page blocks the page for about 1.2 s in one task
  (no extension: no gap over 22 ms in the same window). With Developer Mode on, the network hook adds gaps on page loads
  (530 ms blocked over six loads against 283 ms without the extension) and on a fetch burst (359 ms against 197 ms).

Compare a new run with it:

```sh
cd Extension
pnpm bench:perf -- --out /tmp/perf.json
pnpm bench:perf:compare ../docs/wukongmind/bench/baseline-perf.json /tmp/perf.json --fail-on-regression
```

Refresh it with `pnpm bench:perf -- --out ../docs/wukongmind/bench/baseline-perf.json` when a change is meant to move
the numbers (for example the wake and page-thread fixes), and commit it with that change.
