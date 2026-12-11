# Page-visit history store: design

Status: proposal (T15, B4b; revision 2: write path moved off `handlePageContext`). Design only; no app code. The owner said "Yes, design doc first" (2026-12-07). Nothing the person sees ships before the one-screen design in T17 is approved.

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

Settings: `journal_mode=WAL`, `synchronous=NORMAL`, `PRAGMA foreign_keys=ON` on every connection (SQLite leaves it off, and `visit.page_id`'s `ON DELETE CASCADE` relies on it), `PRAGMA user_version` for migrations, file protection `completeUntilFirstUserAuthentication` (background writes while the phone is locked after first unlock), `isExcludedFromBackup = false` (device backup keeps it; it is the person's data). One connection, owned by the actor and never touched from the main thread. The actor runs one call at a time, so a second (reader) connection would add nothing until a read can overlap a write; add it with the first caller that needs that. A file that is corrupt or newer than the app is moved to `history.sqlite.corrupt` (one copy, the previous one replaced); the clear and delete-all paths must remove that file too, since it still holds browsing text.

## 3. Schema

```sql
CREATE TABLE page (
  id         INTEGER PRIMARY KEY,
  url        TEXT NOT NULL UNIQUE,     -- normalized: no fragment, position collapsed (see 4); query kept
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
CREATE INDEX visit_at ON visit(at DESC, id DESC);   -- id DESC too: the keyset ORDER BY (at, id) then needs no sorter

CREATE VIRTUAL TABLE page_fts USING fts5(
  title, host, url, content='page', content_rowid='id',
  tokenize='unicode61 remove_diacritics 2', prefix='2 3 4'
);
-- triggers keep page_fts in step with page (insert, title update, delete)
```

Why two tables: `page` is one row per URL (small, what suggestions and search read); `visit` keeps the day-by-day list and is what range deletes (B4a, retention) recompute `page` from, so it is part of v1, not optional.

Size: a heavy user does about 100 page loads a day, so about 36k `visit` rows and fewer `page` rows a year, roughly 10 to 20 MB with the index. Retention (section 8) bounds it.

Chinese and other unspaced text: `unicode61` indexes a CJK run as one token, so prefix search matches only from the start of a run. Acceptable for v1 (titles and hosts are mostly spaced; URL matching is by host and path words). If it proves poor, switch the title column to the `trigram` tokenizer in a migration (section 10); this is recorded as an open question.

## 4. Write path (on navigation)

**Not `handlePageContext`.** `AppModel.handlePageContext` is the callback for `PageContext`, the forum-aware reading of a page. It has no title, it also fires for in-flight navigations (`didCommit`, progress updates through `updateNavigationState`), and on Discourse every `history.replaceState` while scrolling (the post number in `/t/slug/123/45` changes) reaches it through `handleRouteMessage`. Hooking history there would count half-loaded pages and one visit per scrolled post. The write path is built from the browser's own navigation in `ForumBrowserModel` instead.

**What is one visit.** One per *committed and finished main-frame load*, or one per *SPA route change to a different page*. Concretely, `ForumBrowserModel` gets one new callback `onVisit: ((HistoryEvent) -> Void)?` (next to `onDidFinishPageLoad`), called from exactly two places:

1. `webView(_:didFinish:)`, after its existing `isCurrentNavigation(navigation)` guard. That guard already drops stale navigations; redirects have settled by then, and failed loads (`didFail`, `didFailProvisionalNavigation`) never reach `didFinish`, so they leave no row. URL is `webView.url`, title is `webView.title`.
2. `handleRouteMessage`, after its existing sender and origin checks, **only for `pushState` and `popstate`**, **only when the web view is not loading** (`!page.isLoading`: during a load `didFinish` is the one source) **and the collapsed route key differs from the tab's last recorded key**. The route observer (`ForumBrowser.swift` ~line 85) wraps both `pushState` and `replaceState` and today posts `{url, title, probe}` with nothing to tell them apart, so the build task adds a `method` field (`push` / `replace` / `pop`) to that message. **`replaceState` never counts a visit**: the observer coalesces calls (`scheduleRoutePublish`, one `setTimeout(0)`), so a `pushState` then `replaceState` in one task posts one message; the `method` is **push if any `pushState`/`popstate` happened since the last publish**, so that push is not reported as `replace` and its visit is not lost. Replace-only: pages rewrite their URL with it while the person scrolls, pans or types (a map's `/maps/@lat,lng,zoom` on every pan, search-as-you-type `?q=a`, `?q=ab`), which on a site with no adapter would otherwise write one row per rewrite. At most it triggers a title-only update of the current row.

**Collapsing position-only routes.** The model keeps one `lastHistoryKey: URL?` per tab. Before comparing or storing, a URL is reduced to its *page key*: the fragment is dropped, and for a **topic** URL on a host that is a known forum or site of that kind (the adapter's `parse(url, basePath:)` is non-nil for the tab's known site, from the forum directory or the registry's recognition of the tab's site, **not** the loose `looseTopicID` path match, which accepts any host with `/t/<slug>/<number>` and would merge `https://shop.example/t/shoes/12?color=red` with `?color=blue`; every other URL on that host, such as `/search?q=rust` or `/latest?order=views`, keeps its path and query), the adapter's `SiteLinks.topicPageURL(_:)` is applied. For Discourse that is `DiscourseRoutes.topicPageURL`, which drops the post number, so `/t/slug/123`, `/t/slug/123/45` and `/t/slug/123/90` are one page and a `pushState`/`popstate` between posts of one topic writes nothing (the scrolling `replaceState` is already ignored by the rule above); `DiscourseRoutes.topicURL(siteURL:topicID:slug:)` is the form the stored URL takes. WordPress's `parse` reads only `?p=` / `?page_id=` (`WordPressRecognitionTests` pins `parse` as nil for a permalink such as `/2026/05/slug/`), so under this gate only those URLs collapse (`?p=1001#comment-9` becomes `?p=1001`, `?page_id=2&utm=x` becomes `?page_id=2`); a permalink, including its `comment-page-2`, keeps path and query and is its own page. Hacker News items collapse to the item URL (`SiteContractTests`). A URL no adapter recognizes keeps its path and query, so `/search?q=a` then `/search?q=b` are two pages. Task 3 pins this with a table test (including the Discourse replaceState-while-scrolling case).

**Title.** From the web view title, trimmed. `ForumBrowserModel.defaultPageTitle` ("WukongMind", what `pageTitle` shows when there is no title) and the empty string both mean *no title*, as `BrowserTabs` and `AppModel+Navigation` already treat them; they are never stored or indexed, and the row shows its host until a real title arrives. `webView.title` can lag behind `didFinish` (`AgentBridge` documents this after a redirect), so the model has a second event, `HistoryEvent.titleOnly(key, title)`, sent when `pageTitle` changes to a real title while the tab's `lastHistoryKey` equals the current page key. It runs `UPDATE page SET title = ? WHERE url = ?` (FTS trigger included) and **does not count a visit**. A title-only event for a page with no row is dropped.

**Per visit, on the main thread:** build a small `HistoryEvent(url, title, at)` and `yield` it into an `AsyncStream` (`AppModel` owns the stream and the actor; `BrowserTabs` wires `onVisit` per tab next to `onDidFinishPageLoad`, around `BrowserTabs.swift:680`). Cost is one URL reduction and one enqueue: target **under 0.1 ms**. Everything else runs in the actor:

1. **Filter**: only http/https; skip `about:`, `blob:`, `data:`, Home and the app's own pages.
2. **Normalize**: the page key above; the query stays on every URL that is not a recognized topic page (it identifies many pages), and no tracking parameters are stripped there (`utm_*`, `fbclid` stay). On a recognized topic page `topicPageURL` drops the query, as it does today: the whole query on Discourse, everything but `p`/`page_id` on a WordPress `?p=` URL (so `utm_*` goes there), and a Hacker News item URL reduces to the item. A WordPress permalink is not a recognized topic here and keeps its query. That is intended: those pages are identified by topic, not query. The same key seen again within 30 s counts as one visit (reload, double `didFinish`); this is shorter than `HomeSites.visitDebounce` (60 s, per site).
3. **Batch**: up to 500 ms or 20 events, then one transaction: upsert `page` (`INSERT ... ON CONFLICT(url) DO UPDATE SET title = CASE WHEN excluded.title != '' THEN excluded.title ELSE title END, visit_count = visit_count + 1, last_at = excluded.last_at`), insert `visit`, FTS through triggers. Expected at a few ms for 20 upserts on an iPhone; measured, not assumed (section 7).
4. **Flush on background**: `scenePhase` background flushes the batch under `beginBackgroundTask`, so the last page of a session is not lost.
5. **Failure** (disk full, corrupt file): log once, drop events, keep the app working. On corruption, move the file aside and start empty; history is a convenience, not user-authored data.

`siteVisits.noteVisit` in `handlePageContext` is untouched; Home tiles keep their own path (open question 2).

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
  func delete(host: String, pathPrefix: String?) async
  func delete(pageID: Int64) async
  func delete(from: Date, to: Date) async      // B4a ranges and pruning; section 8
  func deleteAll() async
}
```

- Paging is keyset (`WHERE (at, id) < (?, ?) ORDER BY at DESC, id DESC LIMIT ?`), so page 40 costs the same as page 1. The history page (T17) asks for 50 rows and the next 50 when the person scrolls near the end; it holds only the rows it shows.
- Search builds an FTS5 query from the typed text: each word escaped, quoted and given a trailing `*` (`"fo"* "ba"*`), so user input can never be parsed as FTS syntax. Empty or one-character queries search nothing.
- Results are value types (`HistoryPage { rows, next cursor }`); the main thread never sees a statement or connection.

## 6. Address-bar suggestions within the keystroke budget

Today `AddressSuggestionsList.rows` is computed in `body`, synchronously, on every keystroke (`PerfProbe.time("HomeSites.matches")` already wraps the site part). A SQLite query in `body` would be wrong. So:

1. The synchronous rows stay exactly as they are: classified actions first, then site matches. **Row 1 (what Return runs) never waits for history.** This keeps the keystroke path unchanged.
2. A debounce-free async lookup starts from the draft change. **Two callers** build suggestion rows and run the chosen one today: `AddressSuggestionsList.rows` (a view; used only by `HomeView`) and `PhoneBrowserBar.currentSuggestionRows` (iPhone; `commitAddress` runs `rows[selectedSuggestionIndex]` from that array, and the submit and VoiceOver handlers read it too). Both must see the same array, or Return would run a different row than the one highlighted. The merge of history rows therefore lives in one shared helper next to `AddressSuggestionsBuilder` (`AddressSuggestionsBuilder.merging(_ rows:, history:)`), which both call with `editState.historyRows`. `AddressEditState` (already isolated from `ForumBrowserModel`, so typing does not republish it) gets a `historyRows: [HistorySuggestion]` published value. On each draft change one `Task` is started and the previous cancelled; the actor answers `suggestions(prefix:limit: 3)`; the task publishes only if the draft is still the same string. Until then, rows already shown that the query would still find for the new draft stay (`HistorySuggestion.matches`); the others go at once.
3. Rows from history are appended **after** the existing rows and fill leftover slots up to the existing limit of 6; they never reorder rows already on screen, so there is no flicker of row 1 or the selected row (`selectedSuggestionIndex` is reset only by draft changes, as today).
4. The suggestion query is an index lookup, not FTS over everything: it matches `host` or the URL without scheme by prefix (`WHERE host >= ? AND host < ?` on `page_host`) and the title by FTS prefix, ordered by `visit_count` and `last_at` (a "frecency"-like score kept simple: `visit_count * recency weight` computed in SQL). `LIMIT 3`. Built: at most 2,000 candidate pages per range are ranked, in index order (a one-letter prefix on 100k pages sorted every page and took about 40 ms; capped it is about 1 ms), and a typed "/" or ":" uses the URL ranges while anything else uses the host range.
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

- **Retention:** keep 90 days of `visit` rows and the `page` rows that still have visits, capped at 50,000 pages (oldest `last_at` first). Pruning is the same operation as a range delete (below), runs in the actor at most once a day after the first batch write, in chunks of 1,000 rows so the writer is never held long. The 90 days and 50,000 are starting values to confirm in T17.
- **`delete(from:to:)`** (B4a ranges and pruning), one transaction per chunk: delete `visit` rows with `at` in the range; for each affected `page`, if it has **no visits left delete the `page` row**, otherwise **recompute** `visit_count = COUNT(visit)`, `first_at = MIN(at)`, `last_at = MAX(at)` from what remains. FTS rows follow the `page` row: the external-content triggers issue the FTS5 `'delete'` command with the old values on page delete and on update (then re-insert on update), so no index entry outlives its page and a recomputed `last_at` leaves search unchanged. `deleteAll()` drops both tables' rows and rebuilds FTS.
- **Clear all saved data** (`AppModel.clearAllSavedData`) also calls `deleteAll()` then `VACUUM`, so the file keeps no deleted text.
- **Forgetting a site.** `siteVisits.remove(siteURL:)` has two callers today: `AppModel`'s forum removal (`AppModel.swift` around line 2263) and `HomeView.confirmRemoval` for an ordinary site (around line 265, straight from the view). Both are routed through **one new `AppModel` method**, `forgetSite(siteURL:)`, which calls `siteVisits.remove(siteURL:)` and `history.delete(host:pathPrefix:)`; neither caller touches the stores directly, so no path leaves pages behind. The host is derived from `siteURL` exactly as `page.host` is stored: parse, lowercase, drop a leading `www.`. A forum with a base path (`siteURL` = origin + path) passes that path as `pathPrefix` so forgetting one forum does not erase other pages on a shared host; an origin-only `siteURL` deletes the whole host. A shared `HistoryHost.of(_:)` function is used by both the write path and `forgetSite`, and a test asserts they agree (`https://www.Example.com` and `https://example.com/a` hit the same rows).
- **Truly gone:** deletion removes FTS entries through the triggers; WAL is checkpointed (`wal_checkpoint(TRUNCATE)`) after a clear. Deleting history does not touch cookies or website data; that is B4a's own step.
- A "history off" setting, if T17 wants one, makes the `onVisit` handler a no-op; the store is not opened.

## 9. Sync and backup

Not synced: history stays out of `CloudSyncController` and `cloudsync*.json`. It is in the device backup. This is the smallest version; syncing browsing history is a privacy decision for the owner, so it is a question, not a task (open question 3).

## 10. Migration

There is nothing to migrate from: no page history exists. The file is created on first write (or first read from the history page). `PRAGMA user_version` is the schema version; each later schema change is one numbered, idempotent step run in a transaction when the actor opens the file. A file newer than the app understands (a downgrade) is not opened: it is moved aside and recreated, because history is rebuildable convenience data.

`SiteVisitStore` is not migrated and not removed here. Existing tiles keep working untouched.

## 11. Proposed build tasks (each 150 to 300 lines)

1. **Perf harness and baseline** (about 200 lines: script, UI test, generator). Add `scripts/ios-perf.sh` wrapping `remote-test.sh`, `device-check.sh` and the existing `PerfProbe`; add a seeded history generator for tests (a plain SQLite file builder, no app dependency) and the launch and address-bar-typing tests of section 7; record the baseline numbers in this doc's folder before any store code lands.
2. **`HistoryStore` actor** (about 300 lines + tests). `history.sqlite`, schema, FTS triggers, `recordBatch`, keyset `visits`, `search`, deletes, retention pruning, `user_version` migrations, corruption fallback. Unit tests on a temporary file: upsert counts, FTS prefix and escaping, paging stability, deletion removes FTS hits, 100k-page paging timing printed.
3. **Write path** (about 200 lines + tests). `onVisit`/`HistoryEvent` on `ForumBrowserModel` fired from `didFinish` and `handleRouteMessage` only (not `handlePageContext`); per-tab `lastHistoryKey`; page-key reduction through the site adapter's `topicPageURL`; title from `webView.title` with `defaultPageTitle` as no title; title-only event on `pageTitle` change; `AsyncStream` enqueue, 500 ms/20-event batching, 30 s same-key debounce, flush on background, "history off" no-op. Tests: key table (Discourse `/t/slug/123`, `/123/45`, `/123/90` collapse; a WordPress `?p=1001#comment-9` collapses to `?p=1001` while a permalink's `comment-page-2` stays a separate page; Hacker News item; an unrecognized `?q=` path does not collapse); `replaceState` (scroll, pan, type-ahead `?q=`) writes nothing; a `pushState` between posts of one Discourse topic writes nothing; a non-forum host with `/t/shoes/12?color=…` keeps its query; on a known Discourse host `/search?q=rust` and `/search?q=swift` are two pages; a push followed by a replace in one task counts as a push; an in-flight navigation writes nothing; title-only update does not bump `visit_count`. Gate: write-cost row of section 7.
4. **Address-bar suggestions** (about 250 lines + tests). `suggestions(prefix:)` query, `historyRows` on `AddressEditState`, cancel-and-replace task, one shared append-only merge helper used by both `AddressSuggestionsList` and `PhoneBrowserBar` (list and commit index agree), VoiceOver row labels. Tests: stale answer is dropped; row 1 unchanged; one lookup per keystroke; the selected index commits the highlighted history row in both callers. Gate: typing and latency rows of section 7 on the iPhone.
5. **Clear and forget tie-in with B4a** (about 150 lines + tests). Wire `delete(from:to:)`, `deleteAll()` (with `VACUUM` and checkpoint) into B4a's clear flow and `clearAllSavedData`; add `AppModel.forgetSite(siteURL:)` and route both callers (forum removal in `AppModel`, `HomeView.confirmRemoval`) through it; `HistoryHost.of`. Depends on B4a landing. Tests: after each delete, no `page`, `visit` or FTS row remains for what was deleted; a range delete that leaves some visits recomputes `visit_count`/`last_at`; host derivation table.
6. **History page** (size set by T17; not started before its screen is approved). Paged list and search over `visits`/`search`. Out of scope here.

Order: 1, 2, 3, then 4 and 5 in either order, 6 after T17. Every task from 2 on reruns the launch and typing measures and attaches the numbers.

## 12. Open questions (with a recommended answer)

1. **Keep the `visit` table in v1?** Decided: yes. Range clears and retention recompute `page` from it (section 8).
2. **Replace `SiteVisitStore` with a view over `page`?** Recommended: not now. Two stores are cheap; merging changes Home's pin and prune rules and risks the launch gate.
3. **Sync history through iCloud?** Recommended: no.
4. **CJK search quality with `unicode61`.** Recommended: ship it, measure with Chinese titles in task 2's tests, and move to `trigram` in a migration only if matches are poor.
5. **Retention numbers (90 days, 50,000 pages).** Recommended: keep until T17 shows them.