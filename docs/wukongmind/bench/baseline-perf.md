# Perf bench

Extension `30d0c8a`, Chrome/158.0.8127.88, 3 run(s) per configuration (none, default, developer), medians. Took 227 s.

| Metric | Median | Samples | What |
|---|---:|---|---|
| `static.backgroundJsBytes` | 4.3 KB | 4.3 KB, 4.3 KB, 4.3 KB | Size of the worker script evaluated on every wake (manifest background.service_worker) |
| `none.browse.longBlocks` | 1 | 3, 1, 1 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `none.browse.blockedMs` | 250 ms | 304 ms, 250 ms, 245 ms | Sum of those gaps during the 6 page loads |
| `none.browse.maxGapMs` | 245 ms | 116 ms, 250 ms, 245 ms | Longest page main-thread gap during the 6 page loads |
| `none.fetch.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.fetch.blockedMs` | 189 ms | 189 ms, 162 ms, 209 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.fetch.maxGapMs` | 189 ms | 189 ms, 162 ms, 209 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `none.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `none.spa.maxGapMs` | 28 ms | 14 ms, 28 ms, 30 ms | Longest page main-thread gap during the SPA route changes |
| `none.agent.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the same window on the heavy page |
| `none.agent.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the same window on the heavy page |
| `none.agent.maxGapMs` | 23 ms | 23 ms, 23 ms, 15 ms | Longest page main-thread gap during the same window on the heavy page |
| `default.browse.swListenerCalls` | 0 | 0, 0, 0 | Extension listener calls in the worker while loading 6 pages |
| `default.browse.contentMessages` | 0 | 0, 0, 0 | Runtime messages from content scripts while loading 6 pages |
| `default.spa.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 8 SPA route changes |
| `default.spa.contentMessages` | 0 | 0, 0, 0 | Content-script messages during 8 SPA route changes |
| `default.tabs.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 6 tab switches, no side panel |
| `default.panel.sidepanelMessagesPerSwitch` | 2 | 2, 2, 2 | Side panel → worker messages per tab switch |
| `default.panel.swListenerCallsPerSwitch` | 2 | 2, 2, 2 | Worker listener calls per tab switch with the side panel open |
| `default.agent.contentMessages` | 0 | 0, 0, 0 | Content-script messages during one agent turn with read_page |
| `default.browse.longBlocks` | 1 | 2, 1, 1 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `default.browse.blockedMs` | 274 ms | 275 ms, 274 ms, 232 ms | Sum of those gaps during the 6 page loads |
| `default.browse.maxGapMs` | 232 ms | 204 ms, 274 ms, 232 ms | Longest page main-thread gap during the 6 page loads |
| `default.fetch.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.fetch.blockedMs` | 181 ms | 289 ms, 164 ms, 181 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.fetch.maxGapMs` | 181 ms | 289 ms, 164 ms, 181 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `default.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `default.spa.maxGapMs` | 18 ms | 13 ms, 18 ms, 31 ms | Longest page main-thread gap during the SPA route changes |
| `default.agent.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the agent turn with read_page on the heavy page |
| `default.agent.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the agent turn with read_page on the heavy page |
| `default.agent.maxGapMs` | 25 ms | 23 ms, 42 ms, 25 ms | Longest page main-thread gap during the agent turn with read_page on the heavy page |
| `default.cold.wakes` | 1 | 1, 1, 1 | Service-worker starts caused by 7 ordinary steps (worker stopped before each) |
| `default.cold.scriptStartMs` | 11.2 ms | 11.2 ms, 10.6 ms, 13 ms | Worker start to first line of the worker script (start, fetch, compile), median of the wakes |
| `default.cold.topLevelEvalMs` | 6.9 ms | 6.9 ms, 6.2 ms, 9 ms | Top-level evaluation of the worker script on a wake, median (the core loads later, inside a listener) |
| `default.cold.heapAfterWakeBytes` | 546.0 KB | 546.0 KB, 546.0 KB, 545.9 KB | Worker JS heap 1 s after a wake, after GC, median |
| `default.warm.heapBytes` | 4.20 MB | 4.20 MB, 4.20 MB, 4.20 MB | Worker JS heap after the warm phases, after GC |
| `developer.browse.swListenerCalls` | 0 | 0, 0, 0 | Extension listener calls in the worker while loading 6 pages |
| `developer.browse.contentMessages` | 0 | 0, 0, 0 | Runtime messages from content scripts while loading 6 pages |
| `developer.spa.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 8 SPA route changes |
| `developer.spa.contentMessages` | 0 | 0, 0, 0 | Content-script messages during 8 SPA route changes |
| `developer.tabs.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 6 tab switches, no side panel |
| `developer.panel.sidepanelMessagesPerSwitch` | 2 | 2, 2, 2 | Side panel → worker messages per tab switch |
| `developer.panel.swListenerCallsPerSwitch` | 2 | 2, 2, 2 | Worker listener calls per tab switch with the side panel open |
| `developer.agent.contentMessages` | 0 | 0, 0, 0 | Content-script messages during one agent turn with read_page |
| `developer.browse.longBlocks` | 3 | 3, 3, 1 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `developer.browse.blockedMs` | 232 ms | 407 ms, 232 ms, 226 ms | Sum of those gaps during the 6 page loads |
| `developer.browse.maxGapMs` | 226 ms | 226 ms, 98 ms, 226 ms | Longest page main-thread gap during the 6 page loads |
| `developer.fetch.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.fetch.blockedMs` | 202 ms | 206 ms, 202 ms, 175 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.fetch.maxGapMs` | 202 ms | 206 ms, 202 ms, 175 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `developer.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `developer.spa.maxGapMs` | 14 ms | 14 ms, 14 ms, 15 ms | Longest page main-thread gap during the SPA route changes |
| `developer.agent.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the agent turn with read_page on the heavy page |
| `developer.agent.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the agent turn with read_page on the heavy page |
| `developer.agent.maxGapMs` | 27 ms | 26 ms, 27 ms, 33 ms | Longest page main-thread gap during the agent turn with read_page on the heavy page |
| `developer.cold.wakes` | 1 | 1, 1, 1 | Service-worker starts caused by 7 ordinary steps (worker stopped before each) |
| `developer.cold.scriptStartMs` | 9.5 ms | 8.4 ms, 13.4 ms, 9.5 ms | Worker start to first line of the worker script (start, fetch, compile), median of the wakes |
| `developer.cold.topLevelEvalMs` | 6.2 ms | 6.2 ms, 4.5 ms, 10.4 ms | Top-level evaluation of the worker script on a wake, median (the core loads later, inside a listener) |
| `developer.cold.heapAfterWakeBytes` | 546.0 KB | 546.0 KB, 546.0 KB, 546.0 KB | Worker JS heap 1 s after a wake, after GC, median |
| `developer.warm.heapBytes` | 4.58 MB | 4.58 MB, 4.58 MB, 4.58 MB | Worker JS heap after the warm phases, after GC |
