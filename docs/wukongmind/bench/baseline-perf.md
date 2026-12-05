# Perf bench

Extension `23ad613`, Chrome/158.0.8127.88, 3 run(s) per configuration (none, default, developer), medians. Took 223 s.

| Metric | Median | Samples | What |
|---|---:|---|---|
| `static.backgroundJsBytes` | 1.18 MB | 1.18 MB, 1.18 MB, 1.18 MB | Size of dist/src/background/background.js |
| `none.browse.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `none.browse.blockedMs` | 283 ms | 290 ms, 254 ms, 283 ms | Sum of those gaps during the 6 page loads |
| `none.browse.maxGapMs` | 283 ms | 290 ms, 254 ms, 283 ms | Longest page main-thread gap during the 6 page loads |
| `none.fetch.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.fetch.blockedMs` | 197 ms | 212 ms, 197 ms, 196 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.fetch.maxGapMs` | 197 ms | 212 ms, 197 ms, 196 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `none.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `none.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `none.spa.maxGapMs` | 15 ms | 19 ms, 15 ms, 15 ms | Longest page main-thread gap during the SPA route changes |
| `none.agent.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the same window on the heavy page |
| `none.agent.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the same window on the heavy page |
| `none.agent.maxGapMs` | 22 ms | 22 ms, 24 ms, 21 ms | Longest page main-thread gap during the same window on the heavy page |
| `default.browse.swListenerCalls` | 18 | 18, 18, 18 | Extension listener calls in the worker while loading 6 pages |
| `default.browse.contentMessages` | 0 | 0, 0, 0 | Runtime messages from content scripts while loading 6 pages |
| `default.spa.swListenerCalls` | 32 | 32, 32, 32 | Worker listener calls during 8 SPA route changes |
| `default.spa.contentMessages` | 8 | 8, 8, 8 | Content-script messages during 8 SPA route changes |
| `default.tabs.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 6 tab switches, no side panel |
| `default.panel.sidepanelMessagesPerSwitch` | 5 | 5, 5, 5 | Side panel → worker messages per tab switch |
| `default.panel.swListenerCallsPerSwitch` | 5 | 5, 5, 5 | Worker listener calls per tab switch with the side panel open |
| `default.agent.contentMessages` | 0 | 0, 0, 0 | Content-script messages during one agent turn with read_page |
| `default.browse.longBlocks` | 1 | 1, 1, 2 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `default.browse.blockedMs` | 299 ms | 299 ms, 261 ms, 325 ms | Sum of those gaps during the 6 page loads |
| `default.browse.maxGapMs` | 261 ms | 299 ms, 261 ms, 222 ms | Longest page main-thread gap during the 6 page loads |
| `default.fetch.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.fetch.blockedMs` | 205 ms | 205 ms, 198 ms, 208 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.fetch.maxGapMs` | 205 ms | 205 ms, 198 ms, 208 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `default.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `default.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `default.spa.maxGapMs` | 15 ms | 14 ms, 15 ms, 15 ms | Longest page main-thread gap during the SPA route changes |
| `default.agent.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during the agent turn with read_page on the heavy page |
| `default.agent.blockedMs` | 1189 ms | 1228 ms, 1183 ms, 1189 ms | Sum of those gaps during the agent turn with read_page on the heavy page |
| `default.agent.maxGapMs` | 1189 ms | 1228 ms, 1183 ms, 1189 ms | Longest page main-thread gap during the agent turn with read_page on the heavy page |
| `default.cold.wakes` | 6 | 6, 6, 6 | Service-worker starts caused by 7 ordinary steps (worker stopped before each) |
| `default.cold.scriptStartMs` | 47.6 ms | 47.6 ms, 54.5 ms, 45.6 ms | Worker start to first line of background.js (start, fetch, compile), median of the wakes |
| `default.cold.topLevelEvalMs` | 22.4 ms | 25.6 ms, 22.4 ms, 20.3 ms | Top-level evaluation of background.js on a wake, median |
| `default.cold.heapAfterWakeBytes` | 1.83 MB | 1.83 MB, 1.83 MB, 1.83 MB | Worker JS heap 1 s after a wake, after GC, median |
| `default.warm.heapBytes` | 2.95 MB | 2.95 MB, 2.95 MB, 2.95 MB | Worker JS heap after the warm phases, after GC |
| `developer.browse.swListenerCalls` | 18 | 18, 18, 18 | Extension listener calls in the worker while loading 6 pages |
| `developer.browse.contentMessages` | 0 | 0, 0, 0 | Runtime messages from content scripts while loading 6 pages |
| `developer.spa.swListenerCalls` | 32 | 32, 32, 32 | Worker listener calls during 8 SPA route changes |
| `developer.spa.contentMessages` | 8 | 8, 8, 8 | Content-script messages during 8 SPA route changes |
| `developer.tabs.swListenerCalls` | 0 | 0, 0, 0 | Worker listener calls during 6 tab switches, no side panel |
| `developer.panel.sidepanelMessagesPerSwitch` | 5 | 5, 5, 5 | Side panel → worker messages per tab switch |
| `developer.panel.swListenerCallsPerSwitch` | 5 | 5, 5, 5 | Worker listener calls per tab switch with the side panel open |
| `developer.agent.contentMessages` | 0 | 0, 0, 0 | Content-script messages during one agent turn with read_page |
| `developer.browse.longBlocks` | 3 | 5, 3, 3 | Page main-thread gaps ≥ 50 ms during the 6 page loads |
| `developer.browse.blockedMs` | 530 ms | 691 ms, 490 ms, 530 ms | Sum of those gaps during the 6 page loads |
| `developer.browse.maxGapMs` | 269 ms | 395 ms, 269 ms, 265 ms | Longest page main-thread gap during the 6 page loads |
| `developer.fetch.longBlocks` | 2 | 2, 3, 2 | Page main-thread gaps ≥ 50 ms during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.fetch.blockedMs` | 359 ms | 359 ms, 394 ms, 313 ms | Sum of those gaps during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.fetch.maxGapMs` | 205 ms | 210 ms, 205 ms, 204 ms | Longest page main-thread gap during a burst of 40 fetch calls with 60 KB JSON replies |
| `developer.spa.longBlocks` | 0 | 0, 0, 0 | Page main-thread gaps ≥ 50 ms during the SPA route changes |
| `developer.spa.blockedMs` | 0 ms | 0 ms, 0 ms, 0 ms | Sum of those gaps during the SPA route changes |
| `developer.spa.maxGapMs` | 15 ms | 19 ms, 15 ms, 15 ms | Longest page main-thread gap during the SPA route changes |
| `developer.agent.longBlocks` | 1 | 1, 1, 1 | Page main-thread gaps ≥ 50 ms during the agent turn with read_page on the heavy page |
| `developer.agent.blockedMs` | 1371 ms | 1889 ms, 1371 ms, 1325 ms | Sum of those gaps during the agent turn with read_page on the heavy page |
| `developer.agent.maxGapMs` | 1371 ms | 1889 ms, 1371 ms, 1325 ms | Longest page main-thread gap during the agent turn with read_page on the heavy page |
| `developer.cold.wakes` | 6 | 6, 6, 6 | Service-worker starts caused by 7 ordinary steps (worker stopped before each) |
| `developer.cold.scriptStartMs` | 47.1 ms | 50.9 ms, 45.4 ms, 47.1 ms | Worker start to first line of background.js (start, fetch, compile), median of the wakes |
| `developer.cold.topLevelEvalMs` | 24.7 ms | 27.4 ms, 22.4 ms, 24.7 ms | Top-level evaluation of background.js on a wake, median |
| `developer.cold.heapAfterWakeBytes` | 2.13 MB | 2.13 MB, 2.13 MB, 2.13 MB | Worker JS heap 1 s after a wake, after GC, median |
| `developer.warm.heapBytes` | 3.34 MB | 3.34 MB, 3.34 MB, 3.34 MB | Worker JS heap after the warm phases, after GC |
