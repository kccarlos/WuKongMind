# History page: design (v2, a paged timeline)

Status: proposal (T18, revision 2 of T17; B4a). Design only; no app code. Nothing here is built until the owner approves the screens. The screens are the boards `PhoneHistory` and `PhoneHistoryFilters` (each with a `Dark` twin) in the unified design canvas, exported to [design/unified-canvas](design/unified-canvas/PhoneHistory.dc.html); the PNG render is a separate task. It supersedes "History segments become All, Conversations, Following" in [design-unified.md](design-unified.md) (section 10). The page-visit store it builds on is [design-page-history.md](design-page-history.md) (T15; built as the factory tasks H1 to H6, called PH1 to PH6 below). **Website data and the Clear browsing data sheet are T19, not here** (cookies, per-site storage, clearing them; [design-website-data.md](design-website-data.md)): History only deletes history.

What the owner said (2026-12-07, on the first version): keep the existing site filter; the list cannot cope with history that grows forever; "Summaries & chats, Asks, Following" may not be every kind of history; time order plus search is good but not enough; think about how an ordinary browser does it (a plain browsing history, plus a data layer for cookies and site data); agreed to three layers: **browsing history, AI content, website data (T19)**; and a paged timeline with a type filter and a site filter.

## 1. Problem and rules

Today `HistoryView.swift` is 921 lines: four segments, sections grouped by forum, a Recent section capped at 30, an Open and More button row on every item, one swipe per delete, and a list built from everything in memory. Chats and finished activity are wiped after a day (`AppModel.swift` at load, around lines 914 to 928, and again after every finished job in `run(recordID:token:)`, around lines 3538 to 3547). Nothing lists the pages the person visited.

Owner rules this design follows:
- Simple page, search, grouping by day, bulk clear (last hour, today, all), a retention setting and Keep, following the extension's rules (#321: **Forever by default, no background work at Forever, a shorter limit asks first with a count before it deletes**; #322: **Keep** is never deleted by cleanup).
- **Speed is a hard gate** (P0-1): nothing here runs at launch or when the drawer opens. Storage is paged, never loaded whole, and never added to `state.json`.
- Design first for anything the person sees: one screen of the smallest version, approved before building.

Non-goals: website data and clearing it (T19); syncing history or the retention choice; the saved-answer reader's look (`SavedAnswerView`); private browsing.

## 2. Inventory: every kind of history, checked in code

Built from the storage, not from the old segment list: every `AppSnapshot` field (`Persistence.swift:46`), every folder next to `state.json`, and the `UserDefaults` keys.

| Kind | Where it lives today | Is it history? | In the timeline |
|---|---|---|---|
| Summary and its chat | `TopicSession` in `state.json` (`sessions`); newest 40 summaries (`SessionRetention.summaryLimit`); exempt today: Kept, open, a summary with a chat (`!session.history.isEmpty`, line 44, only because the 24 h wipe empties chats) or with its own instructions | **History**, AI | AI row, "Summary" or "Summary and chat" |
| Saved answer (Agent, old Research) | `AgentRun` in `state.json` (`agentRuns`); newest 50 (`AppModel.agentRunLimit`) | **History**, AI | AI row, "Answer" |
| Failed or cancelled work | `WorkRecord` in `state.json` (`activities`); newest 100, of which completed ones are not listed | **History**, AI | AI row, "Failed", error in the caption |
| Page visits | not stored today; `history.sqlite` `page` and `visit` (PH2 and PH4) | **History**, pages | Page row, "Page" |
| Browser-agent conversation in the drawer | `TabConversations/<conversationID>.json` (`TabStateStore`), one per tab; removed when the tab closes (`handleTabClosed`) or the conversation is reset (`handleTabConversationReset`); voice turns live inside it | **Tab state, not history.** It is gone with the tab. Its answer is already a row when it is saved: `saveAgentAnswer` (`AppModel.swift` 2343) writes an `AgentRun` with `loop == .agent` only if the answer has a cited source or is long enough (`shouldSaveAnswer`, `savedAnswerMinimumLength`); a short unsourced answer is not history | none |
| Opened topics without a summary | `TopicSession`, newest 60 (`visitLimit`) | A cache for Continue reading and Spotlight | none; page visits cover "what I opened" |
| Agent-read fetched pages | `rawPages` of a session, dropped after 24 h (`agentPagesLifetime`) | A cache | none |
| Home's Sites | `SiteVisitStore`, `UserDefaults wk.siteVisits`, 200 rows | A shortcut list, not history; it also feeds the site filter's "Your sites" (section 3) | none |
| Following | `WatchedTopic` in `state.json` | **Live feature** (unfollow, Check now) | an entry at the top of the page, not rows |
| Running work | `WorkRecord` queued or running | **Live feature** | the Running card at the top, not rows |
| Agent audit log, task records | `AuditLog/`, `Tasks/` (`TaskRecordStore`: tool logs and results of agent work) | Logs and working files, not history | none |
| Closed-tab undo, tab snapshots | `TabSnapshots/`, `browserTabs` | Tab state | none |
| Scripts and site tools | `Scripts/`, `SiteTools/` | Settings, not history | none |
| Downloads (B5, later) | not built | History when built | a third source (section 4): one more `kind` in the AI index table and a "Downloads" chip; no schema change |

So the old three groups were not all of history: they missed page visits (which do not exist yet), and they counted two live features as list rows. **History is exactly three things: page visits, AI items (summaries and chats, answers, failed work), and later downloads.** Following and Running stay as entries at the top.

## 3. The screens

Board `PhoneHistory` (three frames): the list, the Clear menu, Settings › Data &amp; privacy › Keep history with its confirmation. Board `PhoneHistoryFilters` (three frames): AI type with a site filter on; the site sheet; a search.

The list, top to bottom:
1. **Title "History"** and one text button, **Clear** (a menu: Last hour, Today, All; section 7).
2. **Search field** and, beside it, the **site filter** (the funnel; it turns gold while a site is chosen).
3. **Type filter**: a three-part control, **All / Pages / AI**. At accessibility text sizes it becomes a menu button. It is a filter on one list, not three lists.
4. **Site chip**, only while a site is chosen: "Home Lab Talk ✕".
5. **Running**, only while something is queued or running: one card with the progress row and **Cancel**.
6. **Following**, only when a topic is followed: one row, "Following · 3 topics", pushing the existing watched-topic rows and **Check now**. **Running and Following show only when the search is empty, no site is chosen and the type is not Pages**: they are live features, so a filtered list never shows them, and the frame says so.
7. **Day groups**, newest first: Today, Yesterday, then "Friday 4 December" (the year is added for another year). One flat list per day, **page visits and AI items mixed by time**. Each row: type icon (globe for a page, the existing icons for AI), title (two lines at most), caption "site · kind · time", and the pin mark when Kept. Failed work has its error in the caption in the danger colour.
8. **Paging.** The first 50 rows load when the page opens; the next 50 load when the person scrolls within 10 rows of the end. The page holds only the rows it has loaded.

Row behaviour: tap opens the item (a page opens in a tab; a summary or chat opens in the drawer; an answer in `SavedAnswerView`; a failed row opens its page). **Swipe from the left deletes** that row (a page visit deletes that one visit; a summary asks first, as today). **Swipe from the right toggles Keep, on AI rows only** (a page visit cannot be Kept: section 8). Long-press offers the same. The Open and More button rows go. Two gaps found while building HP4, settled the smallest way: in a **search** a page is one row for all its visits (section 4), so it has no swipe or long-press delete (delete from the timeline); and an AI item whose record has left memory (archived) is listed and found but cannot be opened, kept or deleted from the list until its reader and delete path exist (HP5, HP6).

Empty states: no history, "Pages you visit and summaries, answers and chats you make appear here."; no match, "No matches."; a filter with nothing in it, the same lines. **Clear** is disabled when nothing can be cleared. Accessibility: Clear is a text button; each row is one element with title, site, kind, time and "Kept"; day headers are headers; at accessibility sizes rows wrap (captions to two lines). Light and dark use the existing tokens; no new colour (the site chip uses the existing gold wash).

### The site filter, widened from forums to any host, and bounded
The funnel opens a sheet (board `PhoneHistoryFilters`, frame 2): **All sites** (checked), a search field, and **Your sites**. A menu of every host would itself grow forever, so the sheet never lists all hosts:
- With an empty field it lists **Your sites**: the sites in Home's `SiteVisitStore` (at most 200 rows, already in memory) plus the forums, most recent first, at most 20 shown. No new storage and no query.
- With text it runs a bounded prefix query: `SELECT DISTINCT host FROM page WHERE host >= ? AND host < ? LIMIT 20` (index `page_host`), plus the AI items' hosts the same way (`item_host_at`). The person types a few letters; nothing lists 50,000 hosts.
- A site is its **host** (lowercase, no `www.`, the `HistoryHost.of` of PH6), so "Home Lab Talk" and a forum on a base path match every page of that host. Today's filter was by forum (site URL with base path); two forums sharing one host with different base paths are one site here. Accepted for v1.
- The chosen site narrows the timeline and the search, never Clear (Clear is about time; section 7).

## 4. One timeline: how it pages and searches

All three sources are read by **storage, not by an in-memory scan**. Page visits are PH2's `page` and `visit` tables. **AI items get an index in the same file, `history.sqlite`**, so one file answers every question and nothing is added to `state.json`.

### The AI index (a derived table)
```sql
CREATE TABLE item (
  id       INTEGER PRIMARY KEY,
  key      TEXT NOT NULL UNIQUE,   -- 's:<topic key>' | 'a:<run uuid>' | 'f:<work uuid>'  (later 'd:<download id>')
  kind     INTEGER NOT NULL,       -- 0 summary, 1 answer, 2 failed  (3 download, later)
  at       REAL NOT NULL,          -- summary: later of updatedAt and chatUpdatedAt; answer: updatedAt; failed: completedAt or updatedAt
  host     TEXT NOT NULL,          -- HistoryHost.of(siteURL)
  title    TEXT NOT NULL,
  body     TEXT NOT NULL DEFAULT '',  -- searchable: first 4,000 characters of the summary or answer; the error of a failed record
  ref      TEXT NOT NULL DEFAULT '',  -- what a tap opens: topic key, run uuid, or the page URL of a failed record
  kept     INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0 -- 1: no live record backs this row (summary and answer: the content is in an archive file, section 5; failed: the row is the item)
);
CREATE INDEX item_at      ON item(at DESC, id DESC);
CREATE INDEX item_host_at ON item(host, at DESC, id DESC);
CREATE VIRTUAL TABLE item_fts USING fts5(title, body, host, content='item', content_rowid='id', tokenize='trigram');
```
Change to PH2's schema (not built yet, so it costs nothing now): **`visit` gets a `host TEXT NOT NULL` column and the index `visit_host_at(host, at DESC, id DESC)`**, because "pages of host X by time" cannot use `visit_at` alone (`visit` has no host); and PH4 writes the host. `page_fts` stays as T15 approved it (`unicode61`, prefix), because PH5's address-bar suggestions use its prefix match; only `item_fts` is trigram (section 4, search).

The index is **derived**: the sources of truth stay `sessions`, `agentRuns`, `activities` (and the archive files of section 5). A row is a projection (key, date, host, title, an excerpt) and can always be rebuilt.

### One write funnel
One actor method, `HistoryStore.apply(_:)` (HP2; the design called it `HistoryIndex.apply`), is the only writer of `item` besides `archive(_:)`. HP2 built it so: `save()` hands the record arrays to a serial queue (copies of references, no row work on the main thread) and the actor projects them (`HistoryIndex.items`: summaries with a summary, finished runs, failed or cancelled work records except the agent's, whose run carries its error) and compares them with the stored rows, so no fingerprint type is needed. `AppModel` calls it from **one place: the existing `save()`** (not debounced: it runs at every data change, about 40 call sites, and only the file write is coalesced; `saveSettings()` ends in a delayed `save()`; with no record change the diff is empty). The diff touches **only `archived = 0` rows**, so an evicted item is never deleted by it. That one diff covers every way a record changes, so no mutation site needs its own call:

| Event | How the index follows |
|---|---|
| Create, update (a summary written, a chat turn, an answer, a follow-up) | the next `save()` diff upserts the row |
| Delete (swipe, Clear, retention, forum removal, `clearAllSavedData`) | the record is gone from memory, so the diff deletes its `archived = 0` row, unless an archive file exists for it (the app was killed between the file and `archived = 1`), which makes it archived; deleting one record, or a forum's data, removes that file first; for archived items the shared delete planner also calls `HistoryArchive.delete` (section 5); `forgetSite` (PH6) and `clearAllSavedData` also run `DELETE FROM item WHERE host = ?` or `deleteAll` and empty the archive folder |
| Cap eviction (`pruneSessions`, the run cap) | the item is written to the archive first (section 5); its row stays and gets `archived = 1` (a failed record that leaves `activities` past `prefix(100)` in `run(recordID:token:)` gets the same flag, no file); the diff then ignores it |
| Cloud-sync apply (`replaceSyncedData` replaces sessions, runs and watched topics, then saves) | the diff follows; no sync code changes. If an archived item comes back live (sync, or a fresh summary of the same topic), the live record wins: its archive file is deleted and the row goes to `archived = 0` |
| Existing installs (no index yet) | **No launch work of its own.** The first diff after launch compares the live records with the stored `archived = 0` rows and fixes the difference (also repairs a kill between `save()` and the index write); about 190 rows, one transaction, off the main thread, and only if something differs. Opening History before any diff has run runs it once and waits. If launch itself calls `save()`, the cost on the launch path is the enqueue, which the launch gate of section 9 measures |
| `history.sqlite` corruption (PH2 moves the file aside and starts empty) | live records come back with the first diff; archived items are rebuilt by one background pass over the archive folder (each file carries its row fields); until it ends they are missing from the list, never wrong |

### Reads: keyset, one cursor, three sources
The cursor is **(at, src, id)**: `src` is 0 for a visit and 1 for an item (ids of two tables collide, so `src` breaks ties). A page of 50 is a `UNION ALL` of the newest 50 of each source after the cursor, ordered by (at, src, id) descending, limit 50; each branch is a single index range scan, so page 40 costs the same as page 1.

| Filter | Branches | Index used |
|---|---|---|
| All, no site | visit and item | `visit_at`, `item_at` |
| Pages | visit only | `visit_at` |
| AI | item only | `item_at` |
| A site (any type) | the branches of that type with `host = ?` | `visit_host_at`, `item_host_at` |

Day headers are made by the view from the loaded rows (a pure function, never in `body`).

### Search is answered by storage
- Typed text goes to FTS: each word is escaped and quoted, so input cannot be read as FTS syntax. `page_fts` and `item_fts` are queried, joined back to their rows, with the same type and site filters, in 200 ms debounced, cancelled-and-restarted tasks off the main actor. Matched words are bold in the row title. Results are **newest first with the same (at, src, id) cursor and the same 50-at-a-time paging**. T15 ranked by FTS rank; a day-grouped list needs time order, and keyset paging over rank is not stable. In search a page appears once (its `last_at`), not once per visit.
- **This replaces the substring match of today, differently for the two sources.** `item_fts` (AI items) uses `trigram`: a word matches anywhere inside, case-insensitive, and unspaced Chinese text in summaries and answers matches for 3 or more characters. `page_fts` stays word-prefix (`unicode61`), as PH5's suggestions need; a Chinese page title matches from the start of its run (T15 open question 4; a later migration to trigram would also change PH5). Diacritic folding in trigram needs a recent SQLite (HP2 checks `sqlite_version()`).
- **One or two characters** search AI titles by a scan of `item.title` (thousands of rows, a few ms); pages match the same way FTS prefix does for two characters, and a one-character query searches AI titles only.
- The excerpt is capped at 4,000 characters per item, so the index stays small; chat turns are not searched in v1 (the old search did not either).

## 5. Caps under Forever: archive, do not delete

Today the caps delete: 40 summaries (`pruneSessions`), 50 runs (`agentRunLimit`), 100 work records. They exist because the content is in `state.json` (not on disk elsewhere until the `Threads/` move of [design-performance-2.md](design-performance-2.md) lands). Under Forever that would drop history the person never asked to drop, and the list would stop growing at about 190 AI items.

**Decision: the caps keep bounding `state.json` and memory, but eviction archives instead of deleting.**
- **Where evicted content lives:** one file per item in `HistoryArchive/<hash of key>.json` (keys contain slashes) next to `state.json` (not in it): for a summary the title, URL, summary and chat (not `rawPages` or `source`); for an answer the goal, answer, follow-ups and sources. Written once, at eviction, by the same prune that evicts; the record leaves memory only after the file is written (if the write fails it stays and retries at the next prune). The index row stays with `archived = 1`.
- **What a tap opens:** one read-only reader, the body of `SavedAnswerView` fed from the file, with **Open page** (a tab), **Keep** and **Delete**. An archived summary does not open in the drawer and cannot "Check for new replies"; Open page then Summarize again makes a fresh live one. **Gap settled in HP5:** Keep in this reader applies to archived answers only (it returns the answer live and Kept, and the next index diff deletes its file); an archived summary has no live form to return to, so its reader offers Open page and Delete. A failed row needs no file: its index row is the item (title, error, page URL).
- **What sync sees:** exactly what it sees today. Eviction still calls `cloudSync.notePruned` (another device keeps its copy; nothing tells it to delete), the archive is per device and never synced, like page visits.
- **Every delete path reaches it:** the shared delete planner (section 7) deletes by index query, so archived items are found without being in memory; swipe, Clear, retention, `forgetSite` and `clearAllSavedData` all remove the file and the row.
- **Failed work and the 100-record cap:** the cap would let completed records push failed ones out of `activities`. The failed row lives in the index, not in `activities`, so the cap no longer loses it.
- **The "has a chat" exemption goes.** `SessionRetention.plan` skips any session with a chat or its own instructions (`SessionRetention.swift:44`), safe today only because the 24 h chat wipe empties chats within a day. Once HP1 deletes that wipe, keeping the exemption would make every summary with a chat immune to the 40 cap and to the archive, and `state.json` would grow with chat use. So HP1 removes `!history.isEmpty` from the skip (and `hasInstructions`, so a summary with instructions is evicted with its instructions kept in the archive file); the cap and the age pass protect only Kept, open, watched and running topics. A summary with a chat is archived with its chat.
- **Kept** items are never evicted (they stay live, as today). Kept answers do not count toward the 50 (HP5).
- **Not changed:** `visitLimit` 60 and `agentPagesLifetime` are caches, not history; `state.json` still holds at most 40 summaries, 50 answers and 100 records, so launch and save cost do not grow with history. Disk grows with the archive (a summary with a chat is about 10 to 50 KB; ten a day is under 20 MB a year) and is bounded only by the person's Keep history setting. Open question 1.

## 6. Keep history (the retention setting)

One setting rules the whole timeline.
- **Where:** Settings › Data &amp; privacy › **Keep history**: **Forever** (default), **7 days**, **30 days**, **90 days** (the extension's four values). Frame 3.
- **Per device.** `UserDefaults wk.historyRetentionDays` (0 = Forever), never in `state.json`, never synced.
- **Forever does no work.** No pass at launch, none after a job, no timer. **Three** 24-hour rules are deleted (section 11, HP1): the two passes at load, the 24-hour filter after every finished job (`run(recordID:token:)`, around 3543; the `prefix(100)` cap beside it stays), and the sync-side 24-hour chat rule. Without this, a failed record would leave `activities` a day after any later job and a 7, 30 or 90 day limit would be overridden.
- **With a limit:** one pass the first time the store is opened after launch (its first write or History open, never at launch itself) and at most once a day, plus once right after a confirmed change, **off the main thread, in 200-visit chunks**: `delete(from: .distantPast, to: now − limit)` for visits (PH3) and the item planner for AI items. No daily timer.
- **What it deletes:** page visits and AI items (summary with its chat, answer, failed record, archive files) older than the limit by their date. **What it never deletes:** a Kept item; the open topic; a topic with queued or running work; a watched topic; anything running (the existing `SessionRetention` protections, reused). It prunes, not deletes, for sync (`notePruned`), as today.
- **Choosing a shorter limit asks first, with a count** (frame 3): "Delete 2,310 items now?" / "This deletes 2,296 page visits and 14 AI items older than 30 days. Kept items stay. It can't be undone." with **Delete now** and **Cancel**. Cancel leaves the setting. Count 0: no alert. Count failed: the count-free text ("Delete items now?" / "This deletes page visits and AI items older than 30 days. Kept items stay. It can’t be undone."; Clear's titles drop the number: "Delete items from the last hour?", "Delete items from today?", "Delete all items?", with a **Delete items** button). The alert's number comes from the plan made on the tap and that plan is what is deleted. Forever or a longer limit deletes nothing and asks nothing. The count is the planner of section 7, run on the tap, never at launch. **Delete now** after a failed count counts again, then deletes; a second failure ("History could not be read, so nothing was deleted.") or nothing to delete ("Nothing is older than 30 days, so nothing was deleted.") says so, and the limit is stored.
- **Un-keeping an item older than the limit** shows a note until History closes: "No longer kept. It is older than 30 days, so cleanup will remove it." Nothing is deleted at that moment.
- **The 90 days and 50,000 pages of PH2/T15 versus Forever:** Forever means no *age* pruning of visits (T15's daily prune does not run); a limit is the pass above. The 50,000-page cap stays as a storage bound, written next to the setting like the caps of section 5. The 90-day default is dropped.

## 7. Clear (bulk delete) and what an item is

**One item is one row of the timeline**: a page visit, a summary (with its chat), an answer or a failed record. Counts, Clear and retention all count items.

**Clear** opens a menu: **Last hour**, **Today**, **All**, each with its count (frame 2). A choice asks first: "Delete 4 items from the last hour?" / "Kept items stay. Following and running work are not touched. It can't be undone." with a danger **Delete 4 items** and **Cancel**. A range with 0 items is disabled.
- **Two gaps found while building HP6b, left as built:** in the History sheet the system places the toolbar's popover over the title bar, not below Clear as in frame 2 (in the AI panel it hangs below); and the Clear button itself is not disabled when nothing can be cleared (section 3), only the menu's rows are, because the count is made on the tap.
- **What it deletes:** page visits in the range, and summaries with chats, answers and failed records whose date is in the range (last hour is 60 minutes, today since local midnight, all everything). Any type or site filter is ignored: Clear is about time, and the count says what it will do.
- **What it never touches:** Kept items (also under All: un-keep first), the open topic, running work, followed topics, and website data (T19).
- **One planner, two stores.** `HistoryClearPlan(range)` asks `HistoryStore` for the visit count (`COUNT(*) FROM visit WHERE at BETWEEN ? AND ?`) and for the AI item keys (`SELECT key FROM item WHERE at BETWEEN ? AND ? AND kept = 0`), then removes the keys of protected live records in memory (open topic, running, watched). The alert shows visits + remaining keys; deletion uses the same visit predicate (PH3's `delete(from:to:)`, one transaction per chunk) and the same key list (live ones through the swipe's delete calls, once each, one `save()` at the end; archived ones by file and row). **The number in the alert is the number deleted**, and a test asserts it on a seeded store. `All` also runs PH3's `VACUUM` and WAL checkpoint, so the file keeps no deleted text. The plan is written beside `history.sqlite` before anything goes and removed when no visit is left in its range; the next first use of the store finishes one a kill cut short.
- If a count query fails, the count-free text of section 6.

## 8. Keep

- `TopicSession.kept` keeps its meaning: pin mark, swipe from the right, long-press. The index mirrors it (`item.kept`), set by the same diff.
- **Saved answers get Keep too** (HP5): `AgentRun.kept` decoded with a default of false (`decodeIfPresent`), carried by the existing `.run` sync kind. Kept runs are exempt from the age pass and the 50-run cap.
- **Page visits cannot be Kept**: Home's pinned sites are that feature. Failed and running work cannot be kept.

## 9. Speed

| Where | Cost | Gate |
|---|---|---|
| Launch | Forever: the 24 h passes at load and after each job **deleted**. With a limit: one chunked background pass on the store's first open, not at launch. Index writes, the first-save upsert and any backfill run in the actor, never at launch, never on the main thread. | Cold-launch median and p95, 10 runs, before and after, on a seeded state with 40 summaries, 50 runs, 100 records and a generated 100k-page history; not slower at Forever, within noise with a limit |
| Drawer open | None: History is not part of the drawer. | `DrawerPerformanceTests` and `LongThreadDrawerPerfUITests` numbers unchanged |
| History open, first 50 rows | One `UNION ALL` read, off the main thread | first frame with rows under 100 ms on the iPhone at 100k visits and 5k items, touch down to rows (`device-check.sh`); the simulator test (`testHistoryOpenFirstRows100k`) gates only what the list adds after its task starts, because the sheet's presentation is not the list's |
| Page 40 of the timeline | Same query, keyset | within noise of page 1, under 30 ms |
| Search | FTS on the actor, debounced, cancelled | p95 under 50 ms for a 3-letter query at 100k pages and 5k items; no main-thread work per keystroke beyond the text |
| Site sheet typing | bounded prefix query, `LIMIT 20` | under 10 ms p95 |
| `save()` diff | at most about 190 fingerprints, one transaction | under 15 ms off the main thread; main-thread cost is an enqueue under 0.1 ms |
| Clear and Keep history confirm | counts on tap | not on any launch path |

Measure with `-dc-perf-probe` spans and PH1's seeded 100k generator (extended with items); real-device runs only through `scripts/device-check.sh`.

## 10. What is deleted from HistoryView.swift (921 lines)

The target is about 550 to 600 lines in `HistoryView.swift`, plus `HistoryDayGroups.swift` (pure day grouping, about 100) and the model that talks to the store. Line numbers are the current file.

| Delete | Lines (approx.) |
|---|---|
| `HistoryFeed.Segment` (title, icon), `@State segment`, the `Segment` typealias | 7 to 28, 100, 107 |
| `inProgress(in:)`, `count(_:)`, the `recent` list and `recentLimit`, `grouped` (the in-memory feed: the list now comes from the store) | 35 to 91 |
| The segment switch in `listBody` | 167 to 190 |
| The DEBUG `-dc-history-segment` hook | 196 to 204 |
| `filterBar`, `segmentChipsRow`, `segmentMenu`, `segmentChip`, `selectedChipForeground` (kept: `forumMenu`'s job moves to the site sheet) | 229 to 327 |
| `savedSection`, `asksSection`, `recentSection`, the In progress empty row, section header counts | 382 to 466 |
| `forumGrouped`, `otherSitesHeaderRow`, `forumHeaderRow`, `showsForumHeaders` | 118 to 125, 490 to 559 |
| `rowButtons` and every row's Open / More button row | 571 to 582, inside 583 to 870 |

Kept and reused: `taskRow` (Running and failed), `savedRow`, `agentRunRow`, `watchedRow` (on the Following page), `typeIcon`, `statusIcon`, the excerpt helpers, the saved-answer hand-off, the delete-summary dialog.

Ripple (handled by the tasks below):
- `WukongMindTests/DesignTokenTests.swift` (473 to 487) renders `HistoryView` for a scroll-width check; (310 to 362) the selected-chip gold bitmap test goes with the chip.
- `AgentAnswerHistoryTests.swift` (322, 364, 368) builds `HistoryFeed(...)`: move to the day-group and store-backed tests. `HistoryTests.swift`: delete the segment (70), grouped-by-forum (115), capped Recent (98) and kept-first sort (103) tests; rewrite 49, 83, 93; keep the `AgentRun` origin test (125).
- `WukongMindUITests`: every wait for `historySegment-*` waits for the list's existing `historyView` identifier: `HistoryUITests.swift` (all three tests; delete the accessibility-size menu test), `IPadLayoutUITests.swift` (360, 362, the ⇧⌘Y check), `OneLoopLiveAcceptanceUITests.swift` (67), `PhysicalDeviceSmokeTests.swift` (122, 167 to 174: assert a day header instead of "In progress"; open Following before the watched row) and `testManageRowsUseMailStyleSwipeActions` (293; seed `-ui-test-manage-swipe` at `AppModel.swift` 1065 and 3252 to 3270: seed a failed record instead of a completed one).
- `-dc-history-segment` in `AppModel+Assistant.swift` (311) and `docs/DEVELOPMENT.md` (529); `docs/ARCHITECTURE.md` "History limits" (around 856); [design-unified.md](design-unified.md) lines 103 and 340 and the IA board's History stub; String Catalog keys that lose their last use. `SummaryPanel.swift` (1095, 2359) only presents `HistoryView`: no change.

## 11. Build tasks (150 to 300 lines each) and what changes in the other tasks

This doc's tasks are **HP1 to HP7** (HP2b is the archive half of HP2). The old doc's H1 to H7 map as: H1 is HP1; H2 (Keep history row) and H4 (Clear) are HP6; H3 (the list) is HP4; H5 is HP5; H6 is HP7; H7 (page rows) is folded into HP3 and HP4. HP2, HP2b and HP3 are new. Each carries the launch and History-open gates of section 9 (a task that cannot touch launch says so).

| # | Task | Size | Depends on |
|---|---|---|---|
| HP1 | **Retention core.** `HistoryRetention` setting (UserDefaults, four options); delete the 24 h passes at load and after each job (keep `prefix(100)`) and the 24 h chat rule; drop the chat and instructions exemption from `SessionRetention.plan` (test: 41 summaries with chats under Forever leave 40 in `sessions` and 1 archived once HP2b exists, or 1 removed before it) in `CloudSyncEngine.units(session:)` with its test; the planner shell with the `SessionRetention` protections. Tests with a fake clock: protections, boundaries, Forever does nothing. | about 180 + tests | none |
| HP2 | **AI index.** `item` table, trigram `item_fts`, `HistoryStore.apply`, the record diff in `save()`, the `archived = 0` compare, `archived = 1` for failed records leaving `activities`. Tests: create, update, delete and sync apply keep the index equal to memory; a kill between save and index repairs; corruption rebuild of live rows. | about 250 + tests | PH2 |
| HP2b | **Archive.** `HistoryArchive` (write at eviction in `pruneSessions` and the run cap, read, delete, return-to-live), the rebuild pass over the folder. Dropped entirely if open question 1 goes the other way. | about 200 + tests | HP2 |
| HP3 | **Timeline reads.** `HistoryStore.timeline(type:host:after:limit:)` and `search(...)` (the `UNION ALL`, the cursor, the type and site filters, short-query fallback), `sites(prefix:)`. Tests on a seeded store: page stability across inserts, cursor ties, each filter row of section 4, search finds Chinese text, escaping. | about 250 + tests | HP2, PH2, PH4 |
| HP4 | **The list.** The view rewrite: search, type control, site chip and sheet, Running and Following rules, paging near the end, day groups (`HistoryDayGroups`), rows for pages and AI, swipe and long-press, un-keep note, the deletions of section 10, tests and UI tests rewritten. | about 300 net | HP3 |
| HP5 | **Keep on answers and the archived reader.** `AgentRun.kept`, the cap exemption, `.run` sync round trip; the read-only reader for archived items. | about 200 | HP2b |
| HP6 | **Keep history row, Clear and the confirm alerts.** Settings row, the retention pass (chunked, off main), `HistoryClearPlan` shared by Clear and the retention count, the alerts and their count-free fallback. Tests: count equals deletion on a seeded store, Kept and protected records survive, Following untouched. | about 250 + tests | HP1, HP3, PH3 |
| HP7 | **Docs and cleanup.** `DEVELOPMENT.md`, `ARCHITECTURE.md`, `design-unified.md`, String Catalog keys, the debug launch argument. | about 80 | HP4 |

Order: HP1 now (no dependency); HP2 once PH2 has landed, then HP2b; HP3 after PH4; HP4, HP5, HP6 after HP3; HP7 last.

**Changes to the page-history tasks (PH = factory H1 to H6, mapped from their titles in the factory; confirm against the task briefs):**
- **PH1 (seeded 100k fixture):** the generator also sets `visit.host`; HP2 adds a generator for 5,000 `item` rows.
- **PH2 (HistoryStore actor):** add `visit.host` and the index `visit_host_at`; its FTS stays as approved. HP2 owns the `item` table and `item_fts` (PH2 only reserves the next `user_version`); `timeline` and `search` are HP3's, PH2 keeps its pages-only `visits(after:)`.
- **PH3 (deletes):** add `delete(visitID:)` (one visit, recomputing the page row) for the row swipe, and `count(from:to:)` for Clear and the retention count.
- **PH4 (record visits):** write `visit.host` with the same `HistoryHost.of` as PH6.
- **PH5 (page-history rows in suggestions):** unchanged, because `page_fts` is unchanged.
- **PH6 (forget site and clear):** `forgetSite` also deletes the host's AI items and archive files; `clearAllSavedData` also empties `item` and the archive folder. T15's own "task 6: history page" is replaced by HP3 and HP4.

## 12. Open questions (with a recommended answer)

1. **Caps under Forever: archive evicted items to files (recommended) or keep deleting beyond 40 summaries and 50 answers?** Archive keeps the owner's "Forever" true and leaves `state.json` bounded; the cost is a file per evicted item and a read-only reader for archived summaries. If the owner prefers the smaller version: keep the caps as deletes, the index covers only what exists (about 190 AI items), and HP2's archive part and HP5's reader are dropped.
2. **Trigram for `item_fts` only; `page_fts` stays word-prefix.** Recommended: yes (unspaced Chinese matters for summaries; PH5 needs the prefix match). Revisit page search if Chinese titles match poorly.
3. **Search shows a page once, not once per visit; the timeline shows one row per visit.** Recommended: yes (matches Chrome and keeps results short).
4. **Run the age pass at the store's first open after launch, at most daily (and after confirming a change)?** Recommended: yes; iOS has no reliable daily timer and the store is never opened at launch.
5. **Keep on answers and the cap.** Recommended: `AgentRun.kept` now (HP5), exempt from age and from the 50-run cap, no ceiling.
6. **Clear All never deletes Kept items.** Recommended: yes, as the extension; the menu's footnote says so.
7. **Limits delete the whole item (summary with chat), not only the chat.** Recommended: yes, one rule the person can predict.
8. **Completed work records are not listed; Following moves to its own page; a page visit cannot be Kept.** Recommended: yes to all three.
9. **A site is a host.** Two forums with different base paths on one host are one site in the filter. Recommended: accept for v1.
