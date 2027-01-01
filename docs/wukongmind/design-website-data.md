# Website data and Clear browsing data: design

Status: proposal (T19, B6; follows T18's [history page v2](design-history-page.md)). Design only; no app code. Nothing here is built until the owner approves the screens. The screens are the board `PhoneWebsiteData` (with a `Dark` twin) in the unified design canvas, exported to [design/unified-canvas](design/unified-canvas/PhoneWebsiteData.dc.html); the PNG render is a separate task. Private browsing is out of this plan (owner).

What the owner said (2026-12-07, on the history design): an ordinary browser has plain browsing history **and** a data layer where the person can see which sites stored data (cookies and so on) and remove it. The coordinator proposed three layers (browsing history, AI content, website data) with the website-data part as its own design; the owner agreed ("我同意 改设计吧"). History v2 covers the first two layers; this doc is the third, plus one sheet that clears any mix of the three.

## 1. Problem and rules

Today Settings › Data & privacy (`SettingsDataPage`, `SettingsDataHelpPages.swift`) can clear **saved AI data** (by forum, or "Clear All Saved Data…") but nothing shows or removes what websites stored: sign-in cookies, local storage, caches. All tabs share one `WKWebsiteDataStore` (`BrowserTabs.websiteDataStore`, the default store), so a person who wants to sign out of one site, or clear everything after lending the phone, has no way to do it short of deleting the app.

Owner rules this design follows:
- **Design first for anything the person sees: one screen of the smallest version**, approved before building.
- **Speed is a hard gate. Storage is paged, never loaded whole, and never added to `state.json`.** Nothing here runs at launch or when the drawer opens; website data is read only when its screen opens and is never stored by us (WebKit owns it).
- History keeps the extension's rules ([design-history-page.md](design-history-page.md) section 1): ask first with a count before deleting, **Kept** is never deleted, clearing history is about time.

Non-goals: private browsing; per-site permissions (camera, location); blocking cookies; per-site cookie names or values; syncing anything; Safari's data (it is a different store; the screen says so).

## 2. What iOS can and cannot show (checked against the API, to be re-checked on device in WD1)

`WKWebsiteDataStore.default().fetchDataRecords(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes())` returns `[WKWebsiteDataRecord]`. A record has only `displayName` and `dataTypes`.

| Can show | Cannot show |
|---|---|
| One row per record, named by `displayName` (in practice the registrable domain, such as `example.com`) | **Size.** There is no per-site byte count. The screen never shows one, and never promises "frees X MB" |
| Which kinds each site holds: cookies, site storage (local, session, IndexedDB, WebSQL, service workers, offline cache), cache (disk, memory) | **A count of cookies or items** (the record has none) and **cookie names or values** (reading them means `httpCookieStore.getAllCookies()`, all cookies of all sites: not loaded; not in v1) |
| Remove one or more records by type (`removeData(ofTypes:for:)`) or everything since a date (`removeData(ofTypes:modifiedSince:)`) | **When a site last stored something**, and **whether the person is signed in**: the row cannot say "signed in" |
| | **Sites, not subdomains**: `forum.example.com` and `www.example.com` are one row. Third parties that stored data while a page was open (ad, analytics, embeds) also get rows, so the list is longer than the sites the person visited, and some rows are names the person has never typed |

The screen says this in one footer line (board frame 2) rather than hiding it: "Shows which sites stored data on this iPhone. iOS does not report sizes or counts. It is separate from Safari."

## 3. The screens

Board `PhoneWebsiteData` (four frames): Settings › Data & privacy with the new section; Website data; Clear browsing data; the confirmation.

### Settings › Data & privacy (frame 1)
A new section **Browsing data** above "Saved data by site": **Website data** (pushes the page) and **Clear browsing data…** (opens the sheet, blue text). "Saved data by site" stays (it is per-forum AI data, not history). **"Clear All Saved Data…" is removed**: Clear browsing data replaces it; Kept items, followed topics and open tabs now stay (section 5). "Reset Settings to Defaults…" stays.

### Website data (frame 2)
One list, loaded when the page opens (never before):
1. Title "Website data", a search field (filters the loaded list by name; no query to WebKit).
2. A header line "214 sites" and the rows, A to Z. Each row: globe icon, name, caption of the kinds it holds ("Cookies · Site storage · Cache"). No size, no count, no date (section 2).
3. **Remove one site: swipe the row, Remove** (red), then a confirmation dialog: "Remove website data for example.com?" / "You will be signed out of example.com and sites that use it. It can't be undone." **Remove** / **Cancel**. Long-press offers the same. Removing deletes **all kinds** for that record (cookies, site storage, cache); the row leaves the list. Open tabs are **not** reloaded: the page keeps what it has until it loads again, then asks to sign in.
4. **Remove all website data…** as the last row, red. Dialog: "Remove website data for 214 sites?" / "You will be signed out of every site. Your history and saved AI data stay. It can't be undone."
5. States: loading (a spinner row while WebKit answers, once it has taken 300 ms), empty ("No sites have stored data."), failed fetch (one line, **Try again**; the live client cannot fail today because `fetchDataRecords` has no error path, so the state is reachable only through the client protocol's `throws`, and a fake exercises it). While a removal runs, the row shows a spinner.

The list is not paged, because WebKit returns every record in one call; it is a lazy `List` of value rows (name and a small option set). Expected size is a few hundred; the records are held only while the page is open and dropped on leave. Nothing is persisted.

Accessibility: each row is one element ("example.com, Cookies, Site storage"), Remove is also an accessibility action, the search field and rows use text styles; at accessibility sizes the caption wraps. Light and dark use the existing tokens.

### Clear browsing data (frames 3 and 4)
One sheet, opened from Settings. Top to bottom:
1. **Cancel** and the title "Clear browsing data".
2. **Time range**, three-part control: **Last hour / Today / All time** (the same three ranges as History's Clear: "today" is since local midnight). Default: Last hour.
3. **Four checkboxes**, each with one plain line:
   - **Browsing history**: "Pages you visited and recently closed tabs." Checked by default.
   - **AI conversations**: "Summaries, chats, answers, failed work and the Agent’s run records. Kept items stay." Unchecked. The run records are the files in `Tasks/` with their saved results (`TaskRecordMatch.swift`).
   - **Cookies and site data**: "Signs you out of most sites." Unchecked, so nothing signs the person out unless they pick it.
   - **Cache**: "Saved copies of pages. Sites load slower once. You stay signed in." Checked by default.
4. A footnote: "Followed topics and running work are not touched."
5. **Clear data** (danger button), disabled while no box is checked. The choices are not remembered: the sheet opens on the defaults every time.

**Before it deletes**, an alert (frame 4). Browsing history and AI conversations have exact counts; site data has none (section 2), so it gets a plain warning:
- Title "Delete 38 items and site data?" (just "Delete 38 items?" without site data; "Clear cookies and site data?" with only site data (cache alone: below)).
- Body: "This deletes 31 page visits and 7 AI items from today. Kept items stay. It also removes cookies and site data, which signs you out of most sites. It can't be undone." Cache alone: no alert text beyond "Clear cache?" and a **Clear** button (it is not destructive: nothing to lose but load time).
- **Delete** (danger) / **Cancel**. A count of 0 for both history boxes with no site data: **Clear data** shows "Nothing to delete in that range." and the alert does not open. A failed count falls back to the count-free text ("This deletes your page visits and AI items from today.").

**What each box does, and what it never does**
| Box | Deletes | Never |
|---|---|---|
| Browsing history | page visits in the range (T15's store) | AI items; website data; the open tab |
| AI conversations | summaries with chats, answers, failed records in the range, plus archive files | Kept items, the open topic, running work, followed topics |
| Cookies and site data | every type except cache: cookies, local, session, IndexedDB, WebSQL, service workers, offline cache | history; AI items |
| Cache | disk and memory cache | cookies (so no sign-out); history |

**Gap (WD3 review):** All time with AI conversations and zero AI items shows "Nothing to delete in that range." and so does not reach `podcast.deleteAll()`; saved podcasts then stay. Recommended: accept it (the notice is true of what the sheet counts); decide when WD4 removes the old row, which is the only other way to delete podcasts. **Decided (WD4): accepted.** What is saved is only the read-aloud audio cache, and files older than 7 days are pruned.

**Clearing history never signs the person out unless "Cookies and site data" is checked** (rule, and a test, WD3). The two stores are different calls on different objects, so no box implies another.

For site data a time range uses `removeData(ofTypes:modifiedSince:)`, where WebKit decides what "modified" means per type. All time uses `Date.distantPast`. WD1 checks on device what **Last hour** really removes (a sign-in cookie created yesterday should survive it) and, if WebKit cannot honour a short range for a type, the sheet's footnote says "Site data is cleared for all time" for that choice instead of promising a range it cannot keep.

## 4. Deleting website data signs the person out

Said plainly, in three places: the row's confirmation, the Remove all dialog, and the Clear alert. Cookies hold sign-in sessions, so removing a site's data signs out of that site, and of sites that use it for sign-in (a shared login domain is its own row: removing it signs the person out of every site that uses it). Preferences stored by the site (dark mode, reading position, a draft kept in local storage) go too. Agent tabs share that same store (`BrowserTabs.websiteDataStore`), so a running agent task can lose its session; the dialogs for Remove all and All-time site data check `runningTabCount` and, with work running, add "Running work may stop." (no new code path: the same warning string).

## 5. How it reuses History's deletes and T18's Clear

No new deletion logic for history or AI items: the sheet calls what History v2 builds.
- **Browsing history:** PH3's `HistoryStore.delete(from:to:)` and `count(from:to:)` (one transaction per chunk, off the main thread). "All time" also runs PH3's `VACUUM` and checkpoint, as T18 Clear All does.
- **AI conversations:** T18's `HistoryClearPlan(range)` (HP6): the key query `SELECT key FROM item WHERE at BETWEEN ? AND ? AND kept = 0`, the protected-record filter, the swipe's delete calls, archive files. **One small change to HP6:** the plan takes a type mask (`pages`, `ai`) instead of always doing both; History's own Clear passes both, so its behaviour and counts are unchanged, and a test asserts the alert count still equals the deleted number for each mask. Both boxes go through one `save()` at the end.
- **Replaces "Clear All Saved Data…", but not its code.** `AppModel.clearAllSavedData()` does more than the sheet promises: per site, `clearSavedData(forSiteURL:)` cancels non-terminal work (`cancel(record:)`), unwatches every watched topic and deletes every session without checking Kept; then it runs `podcast.deleteAll()`, `tabs.resetToSingleHomeTab()` and `tabStateStore.removeAll()`. The sheet's AI box must not do those. **It always goes through HP6's range planner** (`HistoryClearPlan` with the AI mask; All time is range = all), which already skips Kept items, the open topic, running work and followed topics, and ends in one `save()`. **Podcasts:** with All time, the AI box also calls `podcast.deleteAll()` (it is the only place that deletes saved podcasts once the row goes; shorter ranges leave podcasts alone). Differences from today, on purpose: followed topics stay, running work is not cancelled, Kept stays, **tabs are not reset** (a data clear should not close what the person has open). `clearAllSavedData()` and its single-forum twin stay as they are for their remaining callers: the "Saved data by site" Clear button uses `clearSavedData(forSiteURL:)`; `clearAllSavedData()` is left to the DEBUG `clear-all` action and tests.
- **Site data:** one tiny type, `WebsiteDataClient` (a protocol with the live `WKWebsiteDataStore` implementation and a fake for tests), used by the Website data page and the sheet: `records()`, `remove(records:kinds:)`, `remove(kinds:since:)`. The live one is created from `BrowserTabs.websiteDataStore` only when a screen needs it; neither screen touches the store at init.
- **Website data and `forgetSite`:** removing a site from Home or a forum (PH6's `forgetSite`) still deletes history and AI data only. It does not remove cookies: forgetting a bookmark is not signing out. Open question 3.

## 6. Speed and state

| Where | Cost | Gate |
|---|---|---|
| Launch, drawer open, History open | none: no code of this design runs; the Settings page only builds two rows | cold-launch median and p95, 10 runs, before and after: within noise |
| Settings › Data & privacy opens | two static rows; the store is not touched | the page opens as fast as today |
| Website data opens | one `fetchDataRecords`, async, result mapped off the main thread to a small value array | list visible with rows in under 500 ms for 300 records on the iPhone; no main-thread stall over 16 ms (`-dc-perf-probe` span) |
| Remove site / Remove all | one `removeData` call; nothing blocks the UI | spinner shows, row leaves on completion |
| Clear browsing data sheet | nothing until the tap; counts (indexed `COUNT`) run on **Clear data** | not on any launch path |

Nothing is added to `state.json`, `UserDefaults` or a new file: the record list lives in view state only while the page is open.

Launch gate, WD4: it only removes a row and its dialog, so it adds nothing to launch or to opening a page.

## 7. Build tasks (150 to 300 lines each)

| # | Task | Size | Depends on |
|---|---|---|---|
| WD1 | **Website data client.** `WebsiteDataClient` protocol and live implementation on `WKWebsiteDataStore` (fetch, remove by record, remove since a date, kind mapping: cookies, site storage, cache; sorting and name mapping). Tests on a real `WKWebsiteDataStore.nonPersistent()` (set cookies for two subdomains of one domain and one third party; assert how many records come back and what `displayName` is; remove one record; remove by kind keeps cookies when only cache is removed) and a fake-client test of the mapping. Records what "modified since" removes on device. | about 170 + tests | none |
| WD2 | **Website data page and Settings rows.** The new **Browsing data** section in `SettingsDataPage`, the page (search, rows, swipe and long-press Remove, the two dialogs, loading, empty and failed states, accessibility actions), strings. UI test: seed a cookie with `-ui-test` fixtures in a non-persistent store, open the page, remove the site, assert the row is gone. | about 280 + tests | WD1 |
| WD3 | **Clear browsing data sheet and plan.** The sheet, `ClearBrowsingDataPlan` (options, range, counts, alert text, the mapping of boxes to calls), HP6's type-mask change. Tests: counts equal deletions for each mask on a seeded store; **history only never calls the website-data client's cookie removal** (fake client); cache only never removes cookies; Kept, followed topics and running work survive; nothing to delete shows the notice. | about 290 + tests | WD1, PH3, HP6 (before HP6 lands, the sheet ships with history and site data boxes only) |
| WD4 | **Retire "Clear All Saved Data…" and docs.** Remove the row and its dialog. Callers found by `git grep -E "clearAllData\|clearAllSavedData\|clear-all"`: `SettingsNavigationUITests.swift:744` (the Data page marker moves to the new row's identifier `websiteDataRow`); DEBUG `clear-all` in `AppModel+StateDebug.swift:15,59` stays and keeps calling `clearAllSavedData()` (a test reset, not a person-facing action); `SpotlightTests.swift:151`, `StateTransitionTests.swift:797` and `:1967` keep calling it and need no change because its behaviour is unchanged (section 5). Then `DEVELOPMENT.md`, `ARCHITECTURE.md` ("Website data" paragraph), the privacy page and App Store privacy notes if they mention clearing data, `design-unified.md` data page lines, String Catalog keys that lose their last use, a launch-gate note. | about 150 | WD2, WD3 |

Order: WD1 first (no dependency); WD2 after it; WD3 after PH3 and HP6; WD4 last. WD1 and WD2 can ship without waiting for the history work.

## 8. Open questions (with a recommended answer)

1. **Per-site removal deletes all kinds** (cookies, site storage and cache together). Recommended: yes; a per-kind choice per site is more than the smallest version.
2. **Replace "Clear All Saved Data…" with the sheet, no longer unwatching followed topics or resetting tabs.** Recommended: yes (one place to clear; Following is never touched by a clear; tabs are not data). If the owner wants the old reset of tabs kept, it moves behind All time with AI conversations.
3. **`forgetSite` keeps cookies.** Recommended: yes; removing a site from Home is not signing out. A person who wants it goes to Website data.
4. **Time range for site data may be coarser than the label** (section 3). Recommended: say so in the footnote when WD1 shows WebKit cannot keep it, rather than hide the choice.
5. **No cookie names or counts per site in v1.** Recommended: yes; loading every cookie of every site for a row caption fails the speed rule.
