# Perf bench

Extension `66dc348`, Chrome/158.0.8127.88, 3 run(s) per configuration (none, default, developer), medians. Took 235 s.

| Metric | Median | Samples | What |
|---|---:|---|---|
| `static.backgroundJsBytes` | 1.19 MB | 1.19 MB, 1.19 MB, 1.19 MB | Size of dist/src/background/background.js |
| `none.browse.longBlocks` | 2 | 2, 2, 1 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `none.browse.blockedMs` | 354 ms | 354 ms, 398 ms, 287 ms | Sum of those gaps during the 6 page loads |
| `none.browse.maxGapMs` | 221 ms | 212 ms, 221 ms, 287 ms | Longest page main-thread gap during the 6 page loads |
| `none.fetch.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.fetch.blockedMs` | 298 ms | 260 ms, 298 ms, 304 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.fetch.maxGapMs` | 298 ms | 260 ms, 298 ms, 304 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `none.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `none.spa.maxGapMs` | 17 ms | 22 ms, 17 ms, 14 ms | Longest page main-thread gap during the SPA route changes |
| `none.agent.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the same window on the heavy page |
| `none.agent.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the same window on the heavy page |
| `none.agent.maxGapMs` | 15 ms | 15 ms, 15 ms, 17 ms | Longest page main-thread gap during the same window on the heavy page |
| `default.browse.swListenerCalls` | 0 | 0, 0, 0 | Extension listener calls in the worker while loading 6 pages |
| `default.browse.contentMessages` | 0 | 0, 0, 0 | Runtime messages from content scripts while loading 6 pages |
| `default.spa.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 8 SPA route changes |
| `default.spa.contentMessages` | 0 | 0, 0, 0 | Content-script messages during 8 SPA route changes |
| `default.tabs.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 6 tab switches, no side panel |
| `default.panel.sidepanelMessagesPerSwitch` | 2 | 2, 2, 2 | Side panel → worker messages per tab switch |
| `default.panel.swListenerCallsPerSwitch` | 2 | 2, 2, 2 | Worker listener calls per tab switch with the side panel open |
| `default.agent.contentMessages` | 0 | 0, 0, 0 | Content-script messages during one agent turn with read_page |
| `default.browse.longBlocks` | 2 | 1, 4, 2 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `default.browse.blockedMs` | 369 ms | 311 ms, 419 ms, 369 ms | Sum of those gaps during the 6 page loads |
| `default.browse.maxGapMs` | 204 ms | 311 ms, 131 ms, 204 ms | Longest page main-thread gap during the 6 page loads |
| `default.fetch.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.fetch.blockedMs` | 252 ms | 232 ms, 252 ms, 308 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.fetch.maxGapMs` | 252 ms | 232 ms, 252 ms, 308 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `default.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `default.spa.maxGapMs` | 14 ms | 20 ms, 14 ms, 14 ms | Longest page main-thread gap during the SPA route changes |
| `default.agent.longBlocks` | 1 | 0, 1, 1 | Page main-thread gaps ≥ 50 ms during the agent turn with read_page on the heavy page |
| `default.agent.blockedMs` | 61 ms | 0 ms, 61 ms, 70 ms | Sum of those gaps during the agent turn with read_page on the heavy page |
| `default.agent.maxGapMs` | 61 ms | 37 ms, 61 ms, 70 ms | Longest page main-thread gap during the agent turn with read_page on the heavy page |
| `default.cold.wakes` | 1 | 1, 1, 1 | Service-worker starts caused by 7 ordinary steps (worker stopped before each) |
| `default.cold.scriptStartMs` | 68.5 ms | 92.5 ms, 68.5 ms, 51.7 ms | Worker start to first line of background.js (start, fetch, compile), median of the wakes |
| `default.cold.topLevelEvalMs` | 35.9 ms | 38.6 ms, 35.9 ms, 26.3 ms | Top-level evaluation of background.js on a wake, median |
| `default.cold.heapAfterWakeBytes` | 1.84 MB | 1.84 MB, 1.84 MB, 1.84 MB | Worker JS heap 1 s after a wake, after GC, median |
| `default.warm.heapBytes` | 2.94 MB | 2.94 MB, 2.94 MB, 2.94 MB | Worker JS heap after the warm phases, after GC |
| `developer.browse.swListenerCalls` | 0 | 0, 0, 0 | Extension listener calls in the worker while loading 6 pages |
| `developer.browse.contentMessages` | 0 | 0, 0, 0 | Runtime messages from content scripts while loading 6 pages |
| `developer.spa.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 8 SPA route changes |
| `developer.spa.contentMessages` | 0 | 0, 0, 0 | Content-script messages during 8 SPA route changes |
| `developer.tabs.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 6 tab switches, no side panel |
| `developer.panel.sidepanelMessagesPerSwitch` | 2 | 2, 2, 2 | Side panel → worker messages per tab switch |
| `developer.panel.swListenerCallsPerSwitch` | 2 | 2, 2, 2 | Worker listener calls per tab switch with the side panel open |
| `developer.agent.contentMessages` | 0 | 0, 0, 0 | Content-script messages during one agent turn with read_page |
| `developer.browse.longBlocks` | 3 | 4, 3, 1 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `developer.browse.blockedMs` | 397 ms | 533 ms, 397 ms, 308 ms | Sum of those gaps during the 6 page loads |
| `developer.browse.maxGapMs` | 203 ms | 176 ms, 203 ms, 308 ms | Longest page main-thread gap during the 6 page loads |
| `developer.fetch.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.fetch.blockedMs` | 221 ms | 214 ms, 221 ms, 238 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.fetch.maxGapMs` | 221 ms | 214 ms, 221 ms, 238 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `developer.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `developer.spa.maxGapMs` | 19 ms | 14 ms, 19 ms, 25 ms | Longest page main-thread gap during the SPA route changes |
| `developer.agent.longBlocks` | 0 | 1, 0, 0 | Page main-thread gaps ≥ 50 ms during the agent turn with read_page on the heavy page |
| `developer.agent.blockedMs` | 0 ms | 54 ms, 0 ms, 0 ms | Sum of those gaps during the agent turn with read_page on the heavy page |
| `developer.agent.maxGapMs` | 49 ms | 54 ms, 49 ms, 33 ms | Longest page main-thread gap during the agent turn with read_page on the heavy page |
| `developer.cold.wakes` | 1 | 1, 1, 1 | Service-worker starts caused by 7 ordinary steps (worker stopped before each) |
| `developer.cold.scriptStartMs` | 61.3 ms | 55.4 ms, 61.4 ms, 61.3 ms | Worker start to first line of background.js (start, fetch, compile), median of the wakes |
| `developer.cold.topLevelEvalMs` | 26.6 ms | 22.6 ms, 34.8 ms, 26.6 ms | Top-level evaluation of background.js on a wake, median |
| `developer.cold.heapAfterWakeBytes` | 2.14 MB | 2.14 MB, 2.14 MB, 2.14 MB | Worker JS heap 1 s after a wake, after GC, median |
| `developer.warm.heapBytes` | 3.33 MB | 3.33 MB, 3.33 MB, 3.33 MB | Worker JS heap after the warm phases, after GC |
