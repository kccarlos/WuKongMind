# Page-visit history store: design

Status: proposal (T15, B4b). Design only; no app code. The owner said "Yes, design doc first" (2026-12-07). Nothing the person sees ships before the one-screen design in T17 is approved.

## 1. Problem and rules

Today only per-site visits exist: `SiteVisitStore` (`WukongMind/HomeSites.swift`) keeps at most 200 `SiteVisit` rows (origin, name, count, last visit, pin) as JSON in `UserDefaults` (`wk.siteVisits`), read whole at init and rewritten whole on every counted visit. It feeds Home's Sites grid and the address bar's site matches (`AddressSuggestionsBuilder` calls `HomeSites.matches` on the main thread, per keystroke). There is no list of pages visited, no page titles, and no history search.

Hard rules, from the owner:
- **Speed is a gate.** Launch and address-bar typing must not get slower. Storage is paged, never loaded whole, and never added to `state.json`.
- **Design first for anything the person sees.** This doc fixes the data layer and its API; the history page's screen is T17.
- Local to the device. History does not go through iCloud sync (`cloudsync*.json` stays as it is); see section 9.

Non-goals: tab/back-forward history (WKWebView owns it), a sync protocol, private-tab behavior (the app has no private tabs today; if they arrive, they skip the write path in section 4), UI beyond what T17 draws.

## 2. Storage choice

**SQLite (system `sqlite3`, with FTS5), one file `history.sqlite` in the same folder as `state.json` (Application Support/WukongMind), accessed through a small wrapper actor.** No third-party package.

| Option | Verdict |
|---|---|
| Extend `state.json` | Rejected by the owner's rule. |
| JSON/JSONL file | Must be read whole to search or page; no full-text index. Rejected. |
| SwiftData / Core Data | Heavier launch cost (model container setup), no control over FTS5, harder to keep off the main thread cheaply. Rejected. |
| **SQLite + FTS5** | Pages by index, searches by prefix, opens lazily, is already on every iOS device, and needs no dependency. Chosen. |
| GRDB | Nice API but a new dependency for about 300 lines of wrapper. Not needed. |

Settings: `journal_mode=WAL`, `synchronous=NORMAL`, `PRAGMA user_version` for migrations, file protection `completeUntilFirstUserAuthentication` (background writes while the phone is locked after first unlock), `isExcludedFromBackup = false` (device backup keeps it; it is the person's data). One writer connection and one reader connection, both owned by the actor, never touched from the main thread.

## 3. Schema

```sql
CREATE TABLE page (
  id         INTEGER PRIMARY KEY,
  url        TEXT NOT NULL UNIQUE,     -- normalized: no fragment, tracking params kept off (see 4)
  host       TEXT NOT NULL,            -- lowercased, no "www."
  title      TEXT NOT NULL DEFAULT '',
  visit_count INTEGER NOT NULL DEFAULT 1,
  first_at   REAL NOT NULL,            -- seconds since 1970
  last_at    REAL NOT NULL
);
CREATE INDEX page_last ON page(last_at DESC);
CREATE INDEX page_host ON page(host, last_at DESC);

CREATE TABLE visit (                   -- one row per counted visit; drives "history by day"
  id      INTEGER PRIMARY KEY,
  page_id INTEGER NOT NULL REFERENCES page(id) ON DELETE CASCADE,
  at      REAL NOT NULL
);
CREATE INDEX visit_at ON visit(at DESC);

CREATE VIRTUAL TABLE page_fts USING fts5(
  title, host, url, content='page', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2', prefix='2 3 4'
);
-- triggers keep page_fts in step with page (insert, title update, delete)
```

Why two tables: `page` is one row per URL (small, what suggestions and search read); `visit` keeps the day-by-day list without bloating `page`. If T17's smallest version shows only "last visited", `visit` can be dropped from the first build task (section 11 notes this).

Size: a heavy user does about 100 page loads a day, so about 36k `visit` rows and fewer `page` rows a year, roughly 10 to 20 MB with the index. Retention (section 8) bounds it.

Chinese and other unspaced text: `unicode61` indexes a CJK run as one token, so prefix search matches only from the start of a run. Acceptable for v1 (titles and hosts are mostly spaced; URL matching is by host and path words). If it proves poor, switch the title column to the `trigram` tokenizer in a migration (section 10); this is recorded as an open question.

## 4. Write path (on navigation)

Where: `AppModel.handlePageContext` already sees each committed page and calls `siteVisits.noteVisit`. History records at the same place. `PageContext` has **no title field**, so the title comes from the tab's `ForumBrowserModel.pageTitle` (the `tabBrowser` argument `handlePageContext` already receives; `BrowserTab.title` reads the same value), read on the main thread when the event is built. The plumbing is one read of `tabBrowser.pageTitle` next to the `PageContext` URL, counted in task 3. Not on `didStart`: only pages that finished loading, so redirects and failed loads leave no rows.

Per visit, on the main thread: build a small value `HistoryEvent(url, title, at)` and `yield` it into an `AsyncStream`. That costs a URL normalization and one enqueue: target **under 0.1 ms** on the main thread. Everything else runs in the actor:

1. **Filter**: only http/https; skip `about:`, `blob:`, `data:`, Home, the app's own pages, and nothing else. `pageTitle` is never empty: `ForumBrowserModel` falls back to `defaultPageTitle` ("WukongMind"), so that value is treated as *no title* (as `BrowserTabs` and `AppModel+Navigation` already do) and is never stored or indexed; the row gets the host as a display title until a real one arrives. A title usually settles after the page context is published, and `publish` drops a context equal to the last one, so `handlePageContext` does **not** fire again for a title-only change. The title therefore has its own path: the tab observes its `pageTitle` publish and enqueues a title-only `HistoryEvent` that runs `UPDATE page SET title = ? WHERE url = ?` (and the FTS trigger) without counting a visit.
2. **Normalize**: drop the fragment; keep the query (it identifies many forum pages) but treat a same-URL reload within 30 s as one visit (shorter on purpose than `HomeSites.visitDebounce`, which is 60 s and counts per site, not per page).
3. **Batch**: collect events for up to 500 ms or 20 events, then run one transaction: upsert `page` (`INSERT ... ON CONFLICT(url) DO UPDATE SET title, visit_count+1, last_at`), insert `visit`, trigger-maintained FTS. A transaction of 20 upserts is expected at a few ms on an iPhone; this is measured, not assumed (section 7).
4. **Flush on background**: `scenePhase` going to background flushes the pending batch and asks for a `beginBackgroundTask` so the last page of a session is not lost.
5. **Failure** (disk full, corrupt file): log once, drop events, keep the app working. If `sqlite3_open` reports corruption, move the file aside and start empty; history is a convenience, not user-authored data.

Cost per visit: about one transaction row per navigation, no work on the keystroke path.

`SiteVisitStore` stays as it is for Home tiles in the first build tasks. The host-level counts could later be derived from `page`, but merging them is a separate decision (open question 2), not part of this design.

## 5. Read API (paging and search)

The actor exposes keyset-paged reads; there is no "load all".

```swift
actor HistoryStore {
  func recordBatch(_ events: [HistoryEvent]) async
  /// Newest first. `after` is the last row's (at, id) from the previous page.
  func visits(after: HistoryCursor?, limit: Int = 50) async -> HistoryPage
  /// Full-text search over title, host and url; ranked by FTS rank, then recency.
  func search(_ query: String, after: HistoryCursor?, limit: Int = 50) async -> HistoryPage
  func suggestions(prefix: String, limit: Int) async -> [HistorySuggestion]   // section 6
  func delete(host: String) async
  func delete(pageID: Int64) async
  func delete(from: Date, to: Date) async      // B4a ranges
  func deleteAll() async
}
```

- Paging is keyset (`WHERE (at, id) < (?, ?) ORDER BY at DESC, id DESC LIMIT ?`), so page 40 costs the same as page 1. The history page (T17) asks for 50 rows and the next 50 when the person scrolls near the end; it holds only the rows it shows.
- Search builds an FTS5 query from the typed text: each word escaped, quoted and given a trailing `*` (`"fo"* "ba"*`), so user input can never be parsed as FTS syntax. Empty or one-character queries search nothing.
- Results are value types (`HistoryPage { rows, next cursor }`); the main thread never sees a statement or connection.

## 6. Address-bar suggestions within the keystroke budget

Today `AddressSuggestionsList.rows` is computed in `body`, synchronously, on every keystroke (`PerfProbe.time("HomeSites.matches")` already wraps the site part). A SQLite query in `body` would be wrong. So:

1. The synchronous rows stay exactly as they are: classified actions first, then site matches. **Row 1 (what Return runs) never waits for history.** This keeps the keystroke path unchanged.
2. A debounce-free async lookup starts from the draft change. Two callers build and commit suggestion rows today: `AddressSuggestionsList.rows` (iPad/bar list) and `PhoneBrowserBar.currentSuggestionRows` (iPhone; `commitAddress` runs `rows[selectedSuggestionIndex]` from that array). Both must see the same array, or Return would run a different row than the one highlighted, so the merge of history rows lives in one shared helper next to `AddressSuggestionsBuilder` that both call. `AddressEditState` (already isolated from `ForumBrowserModel`, so typing does not republish it) gets a `historyRows: [HistorySuggestion]` published value. On each draft change a single `Task` is started and the previous one cancelled; the actor answers `suggestions(prefix:limit: 3)`; the task publishes only if the draft is still the same string.
3. Rows from history are appended **after** the existing rows and fill leftover slots up to the existing limit of 6; they never reorder rows already on screen, so there is no flicker of row 1 or the selected row (`selectedSuggestionIndex` is reset only by draft changes, as today).
4. The suggestion query is an index lookup, not FTS over everything: it matches `host` or the URL without scheme by prefix (`WHERE host >= ? AND host < ?` on `page_host`) and the title by FTS prefix, ordered by `visit_count` and `last_at` (a "frecency"-like score kept simple: `visit_count * recency weight` computed in SQL). `LIMIT 3`.
5. **Budget:** the main-thread cost added per keystroke must be 0 ms beyond today's (one cancel plus one task start, measured under 0.1 ms); the actor's answer is aimed at **under 10 ms at p95 on the test iPhone with 100k `page` rows**, and results arrive before the next keystroke at typing speed, so the list fills in the same frame cadence. If a lookup is slower, the person sees the existing rows only, never a stalled keyboard.
6. The first keystroke after the bar opens may find the connection cold. The actor opens its reader connection when the address bar first gains focus (not at launch), so the cost lands on a tap, not on launch.

## 7. Measuring launch and typing

`scripts/ios-perf.sh` does **not exist in this repository today**. What exists: `PerfProbe` (`-dc-perf-probe`, spans and signposts in `io.github.kccarlos.wukongmind.perf`), `DrawerPerformanceTests`, `LongThreadDrawerPerfUITests`, `scripts/device-check.sh --xctrace`, and `scripts/remote-test.sh` (see "Performance measurements" in docs/DEVELOPMENT.md). The first task below therefore creates a thin `scripts/ios-perf.sh` that wraps those; it is not assumed to exist. Real-device runs go only through `scripts/device-check.sh` (shared-phone lock).

What is measured, before the store merges (baseline) and after each task:

| Measure | How | Gate |
|---|---|---|
| **Launch** | Cold launch to first interactive frame on the iPhone, 10 runs, median and p95 (`XCTApplicationLaunchMetric` plus the app's `perfTimeline` moment); a run with an empty history and one with a generated 100k-page file | Median not more than +5 ms vs. baseline; store opened lazily so no open on the launch path |
| **Typing in the address bar** | UI test types a 12-character query into the bar with a generated 100k-page history; `PerfProbe` main-thread ms per keystroke and the `AddressSuggestionsList.body` count per keystroke | Main-thread median per keystroke not more than +1 ms vs. baseline; body count per keystroke unchanged |
| **Suggestion latency** | Span around `suggestions(prefix:)` in the actor (`PerfProbe.time`) | p95 under 10 ms at 100k pages |
| **Write cost** | Span around `recordBatch` and the main-thread enqueue | Main-thread enqueue under 0.1 ms; batch of 20 under 15 ms |
| **Paging** | Time to first 50 rows and to page 40 of 100k visits | Both under 30 ms, and equal within noise |
| **Memory/disk** | File size at 100k pages; resident memory after scrolling 40 pages | Recorded, no gate |

Simulator numbers are noisy and faster than a phone (docs/DEVELOPMENT.md); gates are taken from the iPhone. Generated history comes from a seeded generator in tests, not from real browsing. A deterministic always-on unit test asserts counts, never times (for example: typing starts at most one lookup and cancels the previous).

## 8. Retention and clearing (tie-in with B4a)

B4a is the clear-browsing-data work. This doc assumes it offers a "clear history" range (last hour, today, all time) and a per-site "forget"; if its final design differs, only the call sites change.

- **Retention:** keep 90 days of `visit` rows and the `page` rows they point to, capped at 50,000 pages (oldest `last_at` first). Pruning runs in the actor at most once a day, after the first batch write, in chunks of 1,000 rows so it never holds the writer long. The 90 days and 50,000 are starting values to confirm in T17; they bound file size (section 3).
- **Clear from B4a:** `delete(from:to:)` and `deleteAll()`; "Clear all saved data" (`AppModel.clearAllSavedData`) also calls `deleteAll()` and then `VACUUM`, so the file does not keep deleted text. Per-site forget also calls `delete(host:)`. `siteVisits.remove` has two callers: `AppModel` (removing a forum) and `HomeView.confirmRemoval` (forgetting an ordinary site, straight from the view). Both are routed through one `AppModel` method that calls `siteVisits.remove` and `history.delete(host:)`, so no path leaves pages behind. Both pass a `siteURL` (an origin, plus a base path for forums); the host is derived from it the same way `page.host` is stored (lowercased, `www.` dropped), so the delete matches the rows.
- **Truly gone:** deletion removes FTS entries through the triggers; WAL is checkpointed (`wal_checkpoint(TRUNCATE)`) after a clear. Deleting history does not touch cookies or website data; that is B4a's own step.
- A "history off" setting, if T17 wants one, simply makes the main-thread enqueue a no-op; the store is not opened.

## 9. Sync and backup

Not synced: history stays out of `CloudSyncController` and `cloudsync*.json`. It is in the device backup. This is the smallest version; syncing browsing history is a privacy decision for the owner, so it is a question, not a task (open question 3).

## 10. Migration

There is nothing to migrate from: no page history exists. The file is created on first write (or first read from the history page). `PRAGMA user_version` is the schema version; each later schema change is one numbered, idempotent step run in a transaction when the actor opens the file. A file newer than the app understands (a downgrade) is not opened: it is moved aside and recreated, because history is rebuildable convenience data.

`SiteVisitStore` is not migrated and not removed here. Existing tiles keep working untouched.

## 11. Proposed build tasks (each 150 to 300 lines)

1. **Perf harness and baseline** (about 200 lines: script, UI test, generator). Add `scripts/ios-perf.sh` wrapping `remote-test.sh`, `device-check.sh` and the existing `PerfProbe`; add a seeded history generator for tests (a plain SQLite file builder, no app dependency) and the launch and address-bar-typing tests of section 7; record the baseline numbers in this doc's folder before any store code lands.
2. **`HistoryStore` actor** (about 300 lines + tests). `history.sqlite`, schema, FTS triggers, `recordBatch`, keyset `visits`, `search`, deletes, retention pruning, `user_version` migrations, corruption fallback. Unit tests on a temporary file: upsert counts, FTS prefix and escaping, paging stability, deletion removes FTS hits, 100k-page paging timing printed.
3. **Write path** (about 150 lines + tests). `HistoryEvent` with the title read from `tabBrowser.pageTitle` and normalization/filter, the `AsyncStream` enqueue from `handlePageContext`, the title-only update path from the tab's `pageTitle` publish (default title ignored), 500 ms/20-event batching, flush on background, "history off" no-op. Tests: filter and normalization table; batching; reload within 30 s counts once. Gate: write-cost row of section 7.
4. **Address-bar suggestions** (about 250 lines + tests). `suggestions(prefix:)` query, `historyRows` on `AddressEditState`, cancel-and-replace task, one shared append-only merge helper used by both `AddressSuggestionsList` and `PhoneBrowserBar` (list and commit index agree), VoiceOver row labels. Tests: stale answer is dropped; row 1 unchanged; one lookup per keystroke; the selected index commits the highlighted history row in both callers. Gate: typing and latency rows of section 7 on the iPhone.
5. **Clear and forget tie-in with B4a** (about 150 lines + tests). Wire `delete(from:to:)`, `deleteAll()` (with `VACUUM` and checkpoint) and `delete(host:)` into B4a's clear flow, `clearAllSavedData`, and both per-site forget callers (forum removal in `AppModel`, `HomeView.confirmRemoval`) through one `AppModel` method, with the host derived from `siteURL`. Depends on B4a landing; tests assert history rows and FTS hits are gone after each.
6. **History page** (size set by T17; not started before its screen is approved). Paged list and search over `visits`/`search`. Out of scope here.

Order: 1, 2, 3, then 4 and 5 in either order, 6 after T17. Every task from 2 on reruns the launch and typing measures and attaches the numbers.

## 12. Open questions (with a recommended answer)

1. **Keep the `visit` table in v1?** Recommended: yes if T17 groups the page by day, otherwise start with `page` only (about 40 lines less in task 2).
2. **Replace `SiteVisitStore` with a view over `page`?** Recommended: not now. Two stores are cheap; merging changes Home's pin and prune rules and risks the launch gate.
3. **Sync history through iCloud?** Recommended: no.
4. **CJK search quality with `unicode61`.** Recommended: ship it, measure with Chinese titles in task 2's tests, and move to `trigram` in a migration only if matches are poor.
5. **Retention numbers (90 days, 50,000 pages).** Recommended: keep until T17 shows them.
