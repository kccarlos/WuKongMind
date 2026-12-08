# History page: design (the simpler page)

Status: proposal (T17, B4a). Design only; no app code. Nothing here is built until the owner approves the screen. The screen is the board `PhoneHistory` (and `PhoneHistoryDark`) in the unified design canvas, exported to [design/unified-canvas/PhoneHistory.dc.html](design/unified-canvas/PhoneHistory.dc.html); the PNG render is a separate task. It supersedes "History segments become All, Conversations, Following" in [design-unified.md](design-unified.md) (see section 10). The page-visit store it leaves room for is [design-page-history.md](design-page-history.md) (T15).

## 1. Problem and rules

Today `HistoryView.swift` is 921 lines with four segments (All, Summaries & chats, Asks, Following), sections grouped by forum, a Recent section capped at 30, an Open and More button row on every item, and deletion one swipe at a time. Chats and finished activity are wiped after a day (`AppModel.swift` at load, around lines 914 to 928), with no way to change it.

Owner rules this design follows:
- Simplify the page. Add search, grouping by day, bulk clear (last hour, today, all), a retention setting and Keep, following the extension's rules (#321: **Forever by default, no background work at Forever, a shorter limit asks first with a count before it deletes**; #322: **Keep** is never deleted by cleanup).
- **Speed is a hard gate** (P0-1): nothing here runs at launch or when the drawer opens, and Forever removes work that runs at launch today. Storage is paged, never loaded whole, and never added to `state.json`.
- Design first for anything the person sees: one screen of the smallest version, approved before building.

Non-goals: the page-visit store (T15) and anything that depends on it; syncing the retention choice; changing the saved-answer reader (`SavedAnswerView`).

## 2. The screen

Board `PhoneHistory`, three frames: the list (the screen), the Clear menu, and Settings › Data & privacy › Keep history with its confirmation.

The list, top to bottom:
1. **Title "History"** and one text button, **Clear** (a menu: Last hour, Today, All; section 6).
2. **Search field** and the existing **site filter** (the funnel menu: All sites, then each forum; unchanged from today's `forumMenu`). The filter narrows both search and the day list.
3. **Running**, only while something is queued or running: one card with the existing progress row and **Cancel**. Today this is the "In progress" section; it keeps its job and loses its empty state ("No work is currently running.").
4. **Following**, only when at least one topic is followed: one row, "Following · 3 topics", that pushes the existing watched-topic rows and **Check now** onto a page of their own. Following is a live feature (unfollow, Check now), not history, so it moves out of the list instead of disappearing with its segment.
5. **Day groups**, newest first: Today, Yesterday, then "Friday 4 December" (the year is added for another year). One flat list inside each day; no forum headers. Each row: type icon, title (two lines at most), caption "site · kind · time", and the pin mark when Kept. A **failed or cancelled** work record is a row in its day with the error in the caption in the danger colour (the only finished work records that are listed; section 3).

Row behaviour: tap opens the item (summary or chat in the drawer, an answer in `SavedAnswerView`), exactly as the Open button does now. Swipe from the left deletes (a summary asks first, as today); swipe from the right toggles Keep; long-press offers the same two. The Open and More button rows go: they were the reason every row was tall.

Empty states: no items, "Summaries, answers and chats you make appear here."; no search match, "No matches."; with a site filter on and nothing in it, the same lines. **Clear** is disabled when nothing can be cleared.

Accessibility: Clear is a text button (not an icon); each row reads as one element with title, site, kind, time and "Kept"; day headers are headers; at accessibility text sizes rows wrap (captions to two lines) and nothing collapses into a menu (today's `segmentMenu` goes with the segments). Light and dark use the existing tokens; no new colour.

### Where page visits go (T15), without depending on it
Nothing is drawn for them. When the page-visit store exists, a page visit is one more row type in the same day groups (globe icon, page title, "host · time"; tap opens it in a tab), found by the same search field, counted by the same Clear menu and ruled by the same Keep history setting (section 8). The history-page tasks below build and ship without `HistoryStore`: the list's data comes from one pure function over value snapshots, and a second source is added to that function later, not a second screen.

## 3. What the list holds, dates, search

| Item | Source (all in memory today) | Date used for its day, the range of Clear and the age limit | Searched fields |
|---|---|---|---|
| Saved summary and its chat | `TopicSession` with a summary | later of `updatedAt` and `chatUpdatedAt` | title, summary text, site name |
| Saved answer (Agent, old Research) | `AgentRun` | `updatedAt` | goal, answer, site name |
| Failed or cancelled work | `WorkRecord`, terminal and not completed | `completedAt` or `updatedAt` | title, error, site name |
| Running work | `WorkRecord`, not terminal | not dated; shown in Running | none (not searched) |
| Followed topic | `WatchedTopic` | not dated; shown on the Following page | none |

- **Completed work records are not listed.** Today they appear in "Recent" next to the saved summary they produced (a duplicate), and they were what the one-day wipe was mostly removing. They stay in `activities` under the existing 100-record cap; they no longer show anywhere, so nothing needs to age them out.
- **Search** is case- and diacritic-insensitive substring match over the fields above (`localizedStandardContains`). It works on a value snapshot built once when History opens (id, date, searchable text), in a cancelled-and-restarted task off the main actor, 200 ms after the last keystroke; results are ids. The main thread does no per-keystroke work beyond updating the text.
- **Day groups** come from one pure function `HistoryDayGroups.make(items, calendar, now)`, called when History is visible and its data changes, cached in state, never in `body`. Nothing is computed until History opens.
- The list holds only what it shows today (about 150 records at most, bounded by the caps in section 4). Page visits, when they arrive, are paged 50 at a time by T15's keyset reads and merged by time.

## 4. Every existing limit, and what happens to it

| Limit today | Where | Fate |
|---|---|---|
| Chat history of an unkept session wiped after 24 h | `AppModel.swift` at load (around 914 to 921) | **Removed.** Replaced by Keep history (section 5), which deletes whole items, not just their chat. |
| Unkept chat idle 24 h counts as cleared on every device | `CloudSyncEngine.swift` `units(session:now:)` (around 582) | **Removed** (with its test), so sync no longer sends or applies a cleared chat at Forever; with a limit, the planner's rule governs and sync only sees the result (prune, section 5). |
| Finished work records dropped after 24 h | `AppModel.swift` at load (around 922 to 928) and in `runPull` completion (around 3540) | **Removed.** Completed records are not listed; failed and cancelled ones are governed by Keep history. The 100-record cap (`prefix(100)`) stays. |
| `SessionRetention.summaryLimit` 40 newest summaries; Kept sessions exempt | `SessionRetention.swift` | **Kept.** It bounds `state.json`: the `Threads/<topic key>.json` move from [design-performance-2.md](design-performance-2.md) has not landed (`Persistence.swift` has no `Threads`), so lifting it would break "never added to `state.json`". Stated plainly under the setting (frame 3). |
| `visitLimit` 60 opened topics without a summary | same | **Kept.** Not shown in History; a cache. |
| `agentPagesLifetime` 24 h for agent-read fetched pages | same | **Kept.** Fetched text of a cited topic, not history. |
| `agentRunLimit` 50 saved runs | `AppModel.swift` (around 2320) | **Kept**, except Kept answers (section 7) do not count toward it. |
| Recent section capped at 30 (`recentLimit`) | `HistoryFeed` | **Removed** with the section. |
| Home's Recent (newest 3 History items) | `HomeSites` | Unchanged. |

So "Forever" means: no *age* limit and no age work. The caps above remain as storage bounds and are written next to the setting. Open question 1.

## 5. Keep history (the retention setting)

- **Where:** Settings › Data & privacy › **Keep history**, one row with a menu: **Forever** (default), **7 days**, **30 days**, **90 days**. The same four values as the extension's "Keep conversations".
- **Per device.** Stored in `UserDefaults` (`wk.historyRetentionDays`, 0 = Forever), read when it is needed, never in `state.json` and never synced, because Keep flags and the open topic are local too.
- **Forever does no work.** No pass at launch, none after a job, no timer. The two 24-hour passes at load and the sync-side 24-hour chat rule (section 4) are deleted, so a default install does less at launch than today.
- **With a limit:** one pass over the in-memory records at launch (a plain loop over at most a few hundred values, no I/O of its own) and once right after the person confirms the change. No daily timer: iOS gives no reliable one, and launch is when the app next has work to do anyway. Open question 2.
- **What the pass deletes:** an item (a summary with its chat, an answer, a failed record) whose date (section 3) is older than the limit. **What it never deletes:** a Kept item; the open topic; a topic with queued or running work; a watched topic; anything running. The rules are the existing `SessionRetention` protections, reused, not written again.
- **It prunes, not deletes, for sync:** like `pruneSessions` today it uses `cloudSync.notePruned`, so another device keeps its copy (a per-device limit must not delete other devices' data). The explicit Clear actions use the delete path of the swipe.
- **Choosing a shorter limit asks first, with a count.** The alert (frame 3): "Delete 14 items now?" / "This deletes 14 items older than 30 days. Kept items stay. It can't be undone." with **Delete now** and **Cancel**. Cancel leaves the setting as it was. If the count is 0 the setting changes with no alert. If the count cannot be computed (the case that will exist once page visits are counted by a store query), the count-free text: "Items older than 30 days will be deleted now. Kept items stay." Choosing Forever or a longer limit deletes nothing and asks nothing.
- **The count** is a pure function over the in-memory records (the same planner that does the deletion), run on the tap, never at launch.
- **Un-keeping an item older than the limit** shows a note until History closes, as the extension does: "No longer kept. It is older than 30 days, so cleanup will remove it." (for the open topic: "…after you close it."). Nothing is deleted at that moment.

## 6. Clear (bulk delete)

**Clear** (top right) opens a menu: **Last hour**, **Today**, **All**, each with its count (frame 2). A choice asks first: "Delete 3 items from today?" / "Kept items stay. Following and running work are not touched. It can't be undone." with a danger **Delete 3 items** and **Cancel**. A range with 0 items is disabled.

- **What it deletes:** saved summaries with their chats, saved answers, and failed or cancelled records whose date (section 3) is in the range: last hour is the last 60 minutes, today is since local midnight, all is every date. Any site filter is ignored: Clear is about time, and the count says what it will do.
- **What it never touches:** Kept items (also under All, as cleanup never deletes them; to remove one, un-keep it first), the open topic, running work, followed topics (it never unfollows), and Home's Sites, cookies and website data (browser data is Settings' own step).
- **Paths:** the same delete calls the swipe uses (`deleteSession`, the run and activity removal), called once per item with one `save()` at the end. The count and the deletion come from one planner, so the number in the alert is the number deleted (a test asserts it).
- **Page visits later (T15 §8):** Last hour is `delete(from: now − 1 h, to: now)`, Today is `delete(from: startOfDay, to: now)`, All is `deleteAll()` (T15 then also runs `VACUUM` and a WAL checkpoint). The count adds the store's count; if that query fails, the count-free text of section 5.

## 7. Keep

- `TopicSession.kept` exists and keeps its meaning (the pin mark, swipe from the right, long-press). Today's per-row "More" menu goes; its two actions are the swipe and long-press actions.
- **Saved answers get Keep too**, so the swipe is the same on every row. `AgentRun` has no kept flag today: add `kept: Bool` decoded with a default of false (`decodeIfPresent`, as `TopicSession.kept` does), carried by the existing `.run` sync kind (an older build ignores the extra key). Kept runs are exempt from age cleanup and do not count toward the 50-run cap. They are never auto-deleted and are added by hand, so the growth is the person's choice; revisit when the `Threads` move lands. Open question 3.
- Failed records and running work cannot be kept.

## 8. Page visits: answers to T15's open hooks

- **90 days and 50,000 pages versus Forever.** One setting rules everything in History. When T15's store lands, Forever means no *age* pruning of `visit` rows (the daily prune of T15 §8 does not run) and a limit means `delete(from: .distantPast, to: now − limit)`, run once at launch off the main thread, in T15's 1,000-row chunks. T15's 50,000-page cap stays as a storage bound, written next to the setting like the caps in section 4. The 90-day default is dropped.
- **"History off".** Not part of this page. Forever, a limit and Clear are what the owner asked for; an off switch can be added later at no cost to this design (it is a no-op write path).
- **Ranges:** section 6.
- **Size of T15's task 6 (the history page):** with this design it is only the page-visit row type, one more source in `HistoryDayGroups`, merged paging and the search call: about 200 lines plus tests, because tasks H1 to H4 below build the screen first.
- **Merge order while paging:** saved items are all in memory; page rows come 50 at a time. Items older than the oldest loaded page row wait until the next page loads or the visits end, so a day never shows a gap in the middle.

## 9. Speed

| Where | Cost | Gate |
|---|---|---|
| Launch | Forever (default): the two 24 h passes are **deleted**, so less work. With a limit: one loop over in-memory records. | Cold-launch median and p95 over 10 runs, before and after, on a seeded state with 40 summaries, 50 runs and 100 records; not slower at Forever, within noise with a limit. |
| Drawer open | None: History is not part of the drawer. | `DrawerPerformanceTests` and `LongThreadDrawerPerfUITests` numbers unchanged. |
| History open | Build the value snapshot and day groups once (one pass over the records), then render lazily. Replaces `feed` being rebuilt in `body` today. | `PerfProbe.time("History.open")`, first frame under 100 ms on the iPhone with the seeded state. |
| Typing in search | Cancelled task off the main actor. | No main-thread work per keystroke beyond text state. |
| Clear and Keep history confirm | Count on tap. | Not on any launch path. |

Measure with `-dc-perf-probe` spans and the existing tests; real-device runs only through `scripts/device-check.sh`. T15's task 1 plans `scripts/ios-perf.sh`; if it has landed, use it, otherwise the existing probes above.

## 10. What is deleted from HistoryView.swift (921 lines)

Line numbers are the current file; the target is about 550 to 600 lines in `HistoryView.swift` plus about 100 in a new `HistoryDayGroups.swift` (pure logic, unit-tested), measured when built.

| Delete | Lines (approx.) |
|---|---|
| `HistoryFeed.Segment` (title, icon) and `@State segment`, the `Segment` typealias | 7 to 28, 100, 107 |
| `inProgress(in:)`, `count(_:)`, the `recent` list and `recentLimit`, `grouped` | 35 to 91 (the inits shrink) |
| The segment switch in `listBody` | 167 to 190 |
| The DEBUG `-dc-history-segment` hook | 196 to 204 |
| `filterBar`, `segmentChipsRow`, `segmentMenu`, `segmentChip`, `selectedChipForeground` (kept: `forumMenu`, which becomes the funnel beside search) | 229 to 327 |
| `savedSection`, `asksSection`, `recentSection`, the In progress empty row, `sectionHeader` counts | 382 to 466 |
| `forumGrouped`, `otherSitesHeaderRow`, `forumHeaderRow`, `showsForumHeaders` (no forum headers: days instead) | 118 to 125, 490 to 559 |
| `rowButtons` and every row's Open / More button row | 571 to 582, and inside 583 to 770, 775 to 870 |

Kept and reused: `taskRow` (Running and failed), `savedRow`, `agentRunRow`, `watchedRow` (now on the Following page), `typeIcon`, `statusIcon`, the details and excerpt helpers, the saved-answer reader hand-off, the delete-summary dialog.

Ripple, each handled in the tasks below:
- `WukongMindTests/DesignTokenTests.swift` (473 to 487) renders `HistoryView` through `ExpandedPanel(route: .history)` for a scroll-width check: it should survive; H3 re-runs it.
- `WukongMindTests/AgentAnswerHistoryTests.swift` (322, 364, 368) builds `HistoryFeed(forum:activities:sessions:runs:watched:)` directly: move to `HistoryDayGroups` in H3.
- `WukongMindTests/HistoryTests.swift`: delete the segment tests (line 70), the grouped-by-forum test (115), the capped Recent test (98) and the kept-first sort test (103: Kept now only shows a pin); rewrite the forum-filter and duplicate tests (49, 83, 93) for the new feed; keep the AgentRun origin test (125).
- `WukongMindUITests`: every test that waits for `historySegment-*` waits for the list's existing `historyView` identifier instead (kept, not renamed; `HistoryUITests.swift:86` and `PhysicalDeviceSmokeTests.swift:184,327` already use it): `HistoryUITests.swift` (all three tests: rewrite for list, search, Clear and a day header; delete the accessibility-size menu test), `IPadLayoutUITests.swift` (360, 362, the ⇧⌘Y check), `OneLoopLiveAcceptanceUITests.swift` (67, `historySegment-asks`), and in `PhysicalDeviceSmokeTests.swift` `testExpandedWorkspacesRenderMarkdownAndKeepChatComposerVisible` (122) and `testAgentModeAndWatchedTopics` (172, 174; also line 167 asserts "In progress" with nothing running, and 168 to 169 expect `watchedTopicRow-999999` in the list: assert a day header instead and open the Following page before checking the watched row). `testManageRowsUseMailStyleSwipeActions` (293; seed `-ui-test-manage-swipe`, `AppModel.swift` 1065 and 3252 to 3270) asserts the "In progress" header (312), the "Recent activity" section (313) and swipes a completed record (315 to 322): seed a failed record instead of a completed one and assert its day header. The live smoke test CLAUDE.md names (`testLiveBrowserAgentDarkAndHideSidebar`) does not use the identifiers. All of this is part of H3.
- `WukongMindTests/DesignTokenTests.swift` (310 to 362): the selected-chip gold bitmap test goes with the chip.
- `-dc-history-segment` in `AppModel+Assistant.swift` (311) and the row in `docs/DEVELOPMENT.md` (529): delete.
- `docs/ARCHITECTURE.md` "History limits" paragraph (around 856): rewrite to the table in section 4.
- [design-unified.md](design-unified.md) lines 103 and 340 ("History segments become All, Conversations, Following") and the IA board's History stub: updated to this design.
- String Catalog: remove keys that lose their last use (the segment titles, "Recent", the section headers and empty lines); the catalog completeness test lists any left over.
- `SummaryPanel.swift` (1095, 2359) only presents `HistoryView`; `ScriptViews.swift` and `AssistantStates.swift` only mention it in names and comments: no change.

## 11. Build tasks

Each carries the launch and History-open measurements of section 9 as its gate (a task that cannot affect launch says so in its report).

| # | Task | Size | Depends on |
|---|---|---|---|
| H1 | **Retention core.** `HistoryRetention` (the setting in `UserDefaults`, the four options), the pure planner (what goes, with the `SessionRetention` protections) and its count; delete the two 24 h passes and the 24 h chat canonicalisation in `CloudSyncEngine.units(session:)` with its test; with a limit, one launch pass using `notePruned`. Tests with a fake clock: protections, boundaries, Forever does nothing, count equals deletion. | about 200 lines + tests | none |
| H2 | **Keep history row and confirm.** Settings › Data & privacy row and menu, the count alert and its count-free fallback, the change applies the pass once. | about 120 | H1 |
| H3 | **The list.** `HistoryDayGroups`, the view rewrite (search, days, Running, Following page, failed rows, funnel filter, swipe and long-press), the deletions of section 10, tests and UI tests rewritten, un-keep note. | about 350 net (more is deleted than added) | none (H1 for the note) |
| H4 | **Clear.** The menu, ranges, count alert, one planner shared with H1. Tests: counts equal deletions, Kept and running survive, Following untouched. | about 120 | H3 |
| H5 | **Keep on answers.** `AgentRun.kept`, the cap rule, `.run` sync round trip test. | about 100 | H3 |
| H6 | **Docs and cleanup.** DEVELOPMENT.md, ARCHITECTURE.md, design-unified.md, String Catalog keys, the debug launch argument. | about 80 | H3 |
| H7 | **Page-visit rows** (T15 task 6). One more source in `HistoryDayGroups`, merged paging, search and Clear ranges as in section 8. | about 200 | H3, H4, T15 tasks 2 and 3 |

Order: H1, H3 in parallel; then H2, H4, H5; H6 last; H7 after the store.

## 12. Open questions (with a recommended answer)

1. **Do the count caps (40 summaries, 60 visits, 50 runs, 100 records) stay under Forever?** Recommended: yes in v1, written next to the setting, because sessions and runs still live in `state.json`; lift them when the `Threads` files land.
2. **Run the age pass only at launch (and after confirming a change)?** Recommended: yes. iOS has no reliable daily timer, and an item is invisible-by-age only until the next launch.
3. **Keep on answers and the cap.** Recommended: add `AgentRun.kept` now (H5), exempt Kept answers from age and from the 50-run cap, no ceiling.
4. **Does Clear All delete Kept items?** Recommended: no, as the extension never does; the footnote says so.
5. **Do limits delete the whole item (summary with chat) instead of only the chat, as the 24 h wipe did?** Recommended: yes, one rule the person can predict; Keep protects what they want.
6. **Completed work records no longer listed.** Recommended: yes; the item they produced is the history.
7. **Following moves to its own page.** Recommended: yes (live feature, not history).
