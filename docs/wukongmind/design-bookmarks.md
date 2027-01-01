# Bookmarks: design (B7)

Build status: BM3b built (Bookmarks list, View, Delete All); section 4.5 screenshots are mapped in the PR #426 comment.

**Changed 2027-01-01:** folders, editing, order by hand, search in the list and ⌘D are built: see [section 11](#11-folders-editing-order-and-search). Where it differs from the text above it (non-goals, sections 4.2 and 8, open questions 5 and 8), section 11 holds.

Status: proposal (DS7, plan phase B7; follows G1's [gaps page](gaps-b5-b10.md)). Design only; no app code. The screens are described in text below and drawn as the design canvas boards **PhoneBookmarks** and **PhoneBookmarksDark** ([design canvas](https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK)); the owner reviewed the design with those boards, and the review fixes below are applied.

What G1 found in the running app (main at `a0d02875`): B7 is **partly there**. Home's Sites grid pins *sites* (origins), but a *page* cannot be saved: the page menu has no Add Bookmark, there is no list, and the address bar never suggests a saved page.

## 1. Problem, who it is for, rules

A person reads a long article, a forum topic, a recipe, a docs page. They want to come back to that exact page next week without hunting through History or retyping. Today the only keep-this affordance is the Home pin, and that stores the site (`https://example.com`), not the page. This is the plain expectation of any browser, so a person who finds no Bookmarks in an "AI browser" reads it as unfinished.

For: anyone who browses (not only forum readers). Not for: reading lists, tags, folders, import and export (non-goals below).

Owner rules this design follows:
- **Design first for anything the person sees**, owner approves before any build.
- **Speed is a hard gate.** Nothing new runs on page load, navigation, scrolling, typing or launch unless a measured number shows it costs nothing a person would feel (section 7).
- **Tests first** inside each build task; **smallest complete change**; **one App Store build, no feature flag, nothing hidden**.

Non-goals (v1): folders, tags, editing the title or URL, reordering, import and export of bookmarks files, iCloud sync (open question 3), a Home grid of bookmarks, private browsing, showing bookmarks to the Agent (open question 6), a "bookmark all tabs" command.

## 2. What exists today (checked in code)

| Thing | Where | What it means for B7 |
|---|---|---|
| Home pins: `SiteVisit.isPinned`, `SiteVisitStore.setPinned` | `WukongMind/HomeSites.swift:23-24`, `:174` | Pins are per site. A web site's pin is a field of its `SiteVisit` row, inside a 200-row `UserDefaults` JSON (`maximumSites = 200`, `:132`) that is read whole at init and never synced. A forum's pin is `Forum.isPinned` in the directory (`HomeSites.swift:21-22`), which iCloud Sync does carry (`CloudSyncEngine.swift:97`, `forums`). Neither is a place for pages: it would grow the launch read and prune pages away. |
| Home tiles order and cap | `HomeSites.tiles` `:54`, `limit = 11` `:48` | Home shows at most 11 tiles: no room for pages. |
| Pin and Unpin on a tile | `WukongMind/HomeView.swift:206-226` (long-press menu, `togglePin`) | The pin gesture stays as it is. |
| Page menu | `WukongMind/PhoneBrowserBar.swift:2189-2207`: page section, then Share and Find on Page (only `if let pageURL`), then a section with History and Settings | Add Bookmark joins the `pageURL` group; Bookmarks joins the History and Settings section. |
| Address-bar suggestions | `WukongMind/AddressSuggestions.swift:96-109` (`AddressSuggestionRow`: action, site, history), `:114-115` (limit 6, history 3), `:120` (`merging`), `:133` (`rows`, sites only through `HomeSites.matches`), `:189` (`AddressSuggestionsList.rows`) | Sites are matched synchronously per keystroke; history rows arrive from an async lookup (`AddressEditState.lookUpHistory`, `:19-31`) and are merged after the rows already on screen. Bookmarks follow the history pattern. |
| The second caller of suggestion rows | `PhoneBrowserBar.currentSuggestionRows` (`PhoneBrowserBar.swift:481-492`, the iPhone bar; the Home overlay uses `AddressSuggestionsList.rows`) | Both callers must see the same array, or Return runs another row than the one highlighted. Same rule for bookmarks. |
| A background-actor store opened lazily | `HistoryStore` (`WukongMind/HistoryStore.swift:61`), created on first use by `AppModel.historyStore()` (`WukongMind/AppModel.swift:2678`; "creating it opens nothing") | The pattern to copy for `BookmarkStore`. |
| Page key (URL without fragment, forum post position collapsed) | `HistoryPageKey.of` (`WukongMind/HistoryRecording.swift:7-9`) | One bookmark per page. |
| Panels | `PanelRoute` (`AppModel.swift:53`: topic, history); History's segments (`HistoryView.swift:7-8`: all, summaries, asks, watching) | Bookmarks is not an AI item, so it does not become a History segment (section 4). |
| The toast | `TabClosedToastState` (`BrowserTabsOverview.swift:7`), shown by `closeTabWithUndo` (`AppModel.swift:1480-1538`: 5 s, 8 s with VoiceOver, one slot) and drawn by `TabClosedUndoToast` (`BrowserTabsOverview.swift:1245`, one "Undo" button) in an overlay of `ContentView` (`ContentView.swift:333-349`), and again inside the tab overview, which draws its own copy at `BrowserTabsOverview.swift:483` and `:509` with `onUndo` hard-wired to `app.undoCloseTab()` and sizes its padding from `app.tabClosedToast` (`:504`) | **Not a general toast**: it is tab-closed only, has one hard-coded action, and, being an overlay of the root view, sits *under* a sheet. BM2 makes it take a message and an optional action (section 4.3); no toast can be used from the Bookmarks sheet. |
| Share sheet | `WukongMind/PageShare.swift:8-13` | iOS's "Add to Reading List" there is Safari's list, not ours. Unchanged. |
| Privacy manifest | `WukongMind/PrivacyInfo.xcprivacy` (no tracking, no collected data; UserDefaults and file timestamp reasons declared) | Bookmarks add no required-reason API (section 8). |

Reference screenshots of the closest existing screens (iPhone 18 Pro simulator, iOS 27.2, on the Mac mini via `scripts/remote-test.sh`) are outside the repo, in `/Volumes/Ext/dev/build/wukongmind-design-bookmarks/` on the Mac that ran this task. Light and dark: `page-menu-light.png`, `page-menu-dark.png` (where Add Bookmark and Bookmarks go), `history-light.png`, `history-dark.png` (the closest list: a sheet titled History with a gold Done button; the Bookmarks sheet copies its header and ground), `address-suggestions-light.png`, `address-suggestions-dark.png` (site rows with icon, title, host: the row a bookmark suggestion copies; this fixture had no recorded page history, so no history row shows). Light only, from G1's run: `page-menu.png`, `home-tile-long-press.png` (the pin gesture), `share-sheet.png` (what the system already offers). The probe that took them was throwaway and is not committed; `run-iphone/` holds its raw `run.log` and `test.xcresult`. **Not taken: iPad shots** (the build tasks take them, section 4.5).

## 3. How bookmarks relate to Home pins (no duplicates)

| | Home pin | Bookmark |
|---|---|---|
| Saves | a **site** (`scheme://host`) | a **page** (URL, title, date added) |
| Shown | Home's Sites grid (11 tiles) | the Bookmarks list; address-bar suggestions |
| Made from | Home tile long-press: Pin | page menu: Add Bookmark |
| Store | web sites: `SiteVisitStore` (UserDefaults JSON); forums: the directory (`Forum.isPinned`) | `BookmarkStore` (own file) |

Rules, so the two never overlap:
1. **Add Bookmark never pins, and Pin never bookmarks.** Two separate gestures, two separate stores. Nothing is copied from one to the other.
2. A bookmark whose page is a site's front page (path `/`, no query) is still a bookmark. In address-bar suggestions a **front-page bookmark** (path `/`, no query) is dropped when a site row for the same site is already showing; a bookmark of any other page of that site is never dropped by a site row, and a bookmark row wins over a history row for the same page (dedupe by page key), so a person never sees the same destination twice.
3. Removing a Home tile or "forgetting" a site (PH6) does not delete bookmarks, and deleting a bookmark never unpins a site.

## 4. The screens

All native: a menu row, a sheet with a `List`, a toast. Light and dark use the existing `DCTheme` tokens; no new colour, no custom icon.

### 4.1 Page menu (iPhone and iPad)

```
 [ back  fwd  reload  home ]
 ─────────────────────────────
  Home                               (header rows, as today:
  <site name>                         Home and the current site)
 ─────────────────────────────
  Translate / Watch this topic       (as today, topic pages only)
  ⎘  Add Bookmark          ← new, in the Share / Find on Page group
  ⬆  Share
  🔍 Find on Page
 ─────────────────────────────
  📖 Bookmarks             ← new, above History
  🕘 History
  ⚙  Settings
```
- **Add Bookmark** (icon `bookmark`) shows only where Share shows: a page with a web URL (`pageURL` non-nil, and not Home). Identifier `forumMenuAddBookmark`.
- The menu shows the **Home** and **site header rows** it shows today; Add Bookmark sits below them with Share and Find on Page.
- **Bookmarks** (icon `book`) is always shown, also on Home, so the list is reachable from an empty tab. Identifier `menuBookmarks`.
- The menu is not refreshed while open, so the row always says "Add Bookmark"; saving a page that is already saved does not duplicate it (section 4.3). No "Remove Bookmark" in the menu: deleting happens in the list (open question 2).

### 4.2 Bookmarks list (a sheet)

```
 Bookmarks                      Done
 12 bookmarks
 ┌──────────────────────────────┐
 │ ◉  How the allocator works   │   icon (site icon), title, host
 │    blog.example.com          │   (`ForumIcon`, as the history row)
 ├──────────────────────────────┤
 │ ◉  Roast chicken, the long…  │
 │    recipes.example.org       │
 └──────────────────────────────┘
```
- Opens as a sheet from the menu at `.medium` (drag up to `.large`; at AX5 it opens at `.large`) on iPhone, a form sheet on iPad. The header copies History's: the title, the count line and the gold Done button. Newest first. A lazy `List` of value rows, filled by one store call when the sheet opens.
- **Tap** opens the page in the current tab and closes the sheet. **Swipe** from the trailing edge: Delete (`.tint(DCTheme.danger)`); a full swipe deletes. Delete has no Undo toast (the toast sits under a sheet, section 2); a bookmark is one tap to save again, and Safari does the same. If the delete fails, the row stays (it is restored in place) with "Couldn't delete the bookmark." directly under it.
- **Delete All Bookmarks** sits at the end of the list in v1 and is hidden when the list is empty. It asks first: a confirmation "Delete all %lld bookmarks?" (one: "Delete 1 bookmark?") with "This can't be undone." and a destructive Delete All Bookmarks button.
- A row with no title shows the host.
- States: **empty** ("No bookmarks yet" with the hint "Open a page, then choose Add Bookmark in the page menu."); **list**; **unreadable** (the file exists but cannot be read, for example an I/O error: "Couldn't open your bookmarks." and a **Try again** button; the file is untouched). A file that reads but does not decode is moved aside (section 8) and the list is simply empty. There is no loading state: the call returns in a few milliseconds and the build measures it (section 7).

### 4.3 Saving a page (the toast)

| Case | Result | Toast |
|---|---|---|
| New page | saved with the page title (host if empty), URL, now | "Bookmark added." with **View** (opens the list; arrives with BM3) |
| Already saved | nothing changes (date and title stay) | "Already in Bookmarks." |
| List full (2,000) | not saved | "Bookmarks are full. Delete one to add another." |
| Write failed | not saved | "Couldn't save the bookmark." |

The toast is the existing one made general (BM2): `TabClosedToastState` becomes a message plus an optional action title and handler; `TabClosedUndoToast` shows the action it is given ("Undo" for a closed tab, "View" here); the same one-slot, 5-second (8 with VoiceOver), announced-on-appear rules. The action's colour is `TabClosedUndoToast.undoGold`, the same as Undo. There is one toast slot and the newest toast wins; a pending Undo that a newer toast replaces is lost, which is accepted. Tapping View dismisses the toast. The tab-closed identifiers (`tabClosedToast`, `tabClosedUndoButton`) stay, so its tests do not change. All three callers pass the toast's own action through (`ContentView.swift:339`, `BrowserTabsOverview.swift:483` and `:509`), and the overview's copy takes the same toast state for its padding (`:504`), so a bookmark toast shown while the overview is open runs "View", never `undoCloseTab`. It is an overlay of the root view, so it shows after the page menu closes, which is when Add Bookmark runs.

Addresses saved: `http` and `https` pages only (not `about:blank`, not the app's own Home). The saved address is the page's current URL; two addresses that differ only by fragment are one bookmark (`HistoryPageKey.of`, `HistoryRecording.swift:9`, called with `links: nil`, drops the fragment and nothing else, so a forum topic at two post positions is two bookmarks: open question 9).

### 4.4 Address-bar suggestions

A bookmark row looks like the history row (`ForumIcon`, title, host, with secondary text in `DCTheme.inkMuted`) with a small `bookmark.fill` mark after the title, so a person can tell a saved page from a visited one. Order: classified actions, sites, **bookmarks (at most 2)**, history (at most 3), total still 6, nothing already on screen reorders. Matching: a typed prefix of the title's words, of the host (without `www.`) or of the address without its scheme, case-insensitive; newest first. Tapping opens the page. Identifier `addressSuggestion-bookmark-<url>`.

### 4.5 Every state, light and dark, iPhone and iPad

The screens use only system and `DCTheme` colours, so dark is the same layout with the dark tokens. Each row below is shot in light and dark on iPhone 18 Pro and on an iPad (Air 11-inch) by its build task (section 9), and the task is not done until all four shots exist.

| State | iPhone | iPad | Light and dark |
|---|---|---|---|
| Page menu with Add Bookmark and Bookmarks | menu from the avatar | the same menu, same rows | system menu: follows the system |
| Toast "Bookmark added." with View | bottom overlay above the bar, as "Tab closed." | the same, capped at 460 pt wide in split view (as today) | the toast's existing ground and gold-action tokens (both have a dark value) |
| Bookmarks list, empty | sheet at `.medium` | form sheet | secondary text uses `.secondary` (4.5:1 or better in both) |
| Bookmarks list, 12 rows | sheet, swipe to Delete | form sheet; hover highlight on rows | title `.primary`, host `.secondary` |
| Bookmarks list, AX5 | sheet at `.large`, rows stacked | form sheet, rows stacked | same |
| Unreadable | text and **Try again** | the same | system colours |
| Suggestion row (bookmark) | row after the sites, before history | the same list under the iPad address bar | the mark is `bookmark.fill` in the history row's icon colour |

## 5. Strings (exact English; zh-Hans and zh-Hant follow in the build, all three languages in `Localizable.xcstrings`)

| Key | English | Comment for translators |
|---|---|---|
| menu add | Add Bookmark | Page menu: save this page |
| menu list | Bookmarks | Page menu: open the list of saved pages |
| list title | Bookmarks | Sheet title |
| done | Done | (existing key) |
| count | %lld bookmarks | Header; plural variants one / other |
| empty title | No bookmarks yet | |
| empty hint | Open a page, then choose Add Bookmark in the page menu. | |
| unreadable | Couldn't open your bookmarks. | |
| retry | Try again | (existing key) |
| added | Bookmark added. | Toast |
| view | View | Toast action |
| exists | Already in Bookmarks. | Toast |
| full | Bookmarks are full. Delete one to add another. | Toast |
| failed | Couldn't save the bookmark. | Toast |
| delete | Delete | Swipe action and VoiceOver action |
| delete failed | Couldn't delete the bookmark. | Inline, under the row that stayed |
| delete all failed | Couldn't delete all bookmarks. | Footer under Delete All Bookmarks when the write failed |
| delete all | Delete All Bookmarks | List-end button and confirmation button |
| delete all title | Delete all %lld bookmarks? | Confirmation title; plural variants one ("Delete 1 bookmark?") / other |
| delete all message | This can't be undone. | Confirmation message |
| VO suggestion | Open %@, bookmark, %@ | VoiceOver: title, then host |

## 6. Accessibility

- **VoiceOver:** each list row is one element: label = title (or host), value = host, trait button; one custom action, "Delete" (`.accessibilityAction(named:)`, the pattern of Home's tile, `HomeView.swift:206-207`). A suggestion row reads "Open <title>, bookmark, <host>". The menu rows have text labels. The toast is announced when it appears (the existing path, `AppModel.swift:1523`). The count line is a header. After a delete, focus moves to the next row, or to the empty message when the list is empty.
- **Dynamic Type up to AX5:** text styles only (`.body` title, `.caption` host). At accessibility sizes the row stacks (icon above text, the title wraps to three lines, the host to two) and the sheet opens at `.large`. **BM3 must check this**: a UI test at AX5 asserts the first row's title and the Delete swipe action are reachable and the title is not truncated to one line, and the screenshots in section 4.5 include AX5.
- Contrast: system colours; red only on the destructive swipe action, with its text; the bookmark mark in suggestions is also in the VoiceOver label, never colour alone.
- Reduce Motion: no custom animation (system list deletion only). Hit targets 44 pt (system rows).

## 7. Speed budget

Principle: **nothing of this design runs until the person asks.** The bookmark file is not opened at launch, on a page load, on navigation, while scrolling, or when the page menu opens.

| Where | Cost | Gate |
|---|---|---|
| Launch | none: `BookmarkStore` is created on first use (like `historyStore()`, `AppModel.swift:2678`), and creating it opens nothing | cold-launch median and p95, 10 runs, before and after, `scripts/ios-perf.sh` (`LaunchPerfUITests`): median within +5 ms of baseline, also with a seeded 2,000-bookmark file |
| Page load, navigation, scrolling | none: no `WKNavigationDelegate` or script code is added; a page is never looked up to see whether it is bookmarked | no new `PerfProbe.hit` on those paths; the existing perf JSON for browsing is unchanged within noise |
| Page menu opens | two static rows; no store access | the menu builds as fast as today (`PerfProbe` span) |
| Add Bookmark (a tap) | one actor call: key the URL, insert, atomic write of the file, off the main thread; the main thread sends and awaits the result for the toast | main-thread cost under 1 ms; the 2,000-row write under 30 ms on the iPhone (recorded) |
| Bookmarks list opens (a tap) | one actor call loads the file (about 400 KB at the cap) and returns value rows | rows visible under 200 ms for 2,000 on the iPhone |
| Typing in the address bar | bookmarks are looked up in the **same single task** as history (`lookUpHistory`, cancel and replace), from the actor's in-memory array; the file is read when the bar gains focus (`warmUp`), not at launch; the synchronous rows are untouched, so row 1 never waits | `BrowsingPerfUITests` already measures `keystroke.busyMsPerKey` with and without the 100k-page history file (lines 98-145); BM4 adds the same run with a seeded 2,000-bookmark file (`-dc-bookmarks-file`): median per keystroke not more than +5 ms vs the history-only run (owner 2026-12-09, was +1 ms), the first history row appears no later than today, `AddressSuggestionsList.body` count per keystroke unchanged, lookup p95 under 5 ms |
| Memory | the array lives in the actor after first use (about 1 MB at the cap) | recorded, no gate |

Measured by `scripts/ios-perf.sh` (it exists on main; simulator) and, for the numbers a person would feel, `scripts/device-check.sh --xctrace` on the iPhone 13 (never `devicectl`). Simulator numbers are noisy and faster than a phone; gates are taken from the iPhone. If a gate is missed, the build does not merge and the design changes (a bigger lookup moves to SQLite, open question 1).

## 8. Storage, privacy, and Apple review notes

**Store: one JSON file, `bookmarks.json`, next to `state.json` in Application Support/WukongMind, owned by an actor.** Fields per bookmark: `url`, `title`, `addedAt`. At most 2,000 (about 400 KB). Writes are atomic (temp file then rename), with file protection `completeUntilFirstUserAuthentication`; the file is in the device backup. A file that reads but does not decode is moved to `bookmarks.json.corrupt` (one copy, the previous one replaced) and the store starts empty; a file that cannot be read at all (an I/O error) is left alone, the list shows the unreadable state (section 4.2), and no write replaces it until a read succeeds. **Clear browsing data** does not remove it (open question 10).

| Option | Verdict |
|---|---|
| Add a bookmark list to `SiteVisitStore` or `state.json` | Rejected: read whole at launch, and pruned (200 sites). Owner rule: nothing new at launch. |
| Put a `bookmark` table into `history.sqlite` | Rejected: Clear browsing data and "delete all history" must never touch bookmarks, and a corrupt history file is moved aside (design-page-history section 2). Different life cycle, different file. |
| **A small JSON file in an actor** | Chosen: bounded size, no schema, no SQL, about 150 lines, loaded only when used, matched in memory in under a millisecond. |
| A second SQLite file | Not needed at 2,000 rows; it is the fallback if a gate in section 7 is missed. |

**Privacy.** Local to the device. Not sent anywhere, not in analytics, not in AI prompts (the Agent has no bookmark tool; open question 6), not in iCloud sync (open question 3). The list shows the titles and addresses of pages the person chose to save, so it is as sensitive as History: it is in the device backup like `state.json`. **Clear browsing data** (WD3, [design-website-data.md](design-website-data.md)) and History's Clear never delete bookmarks, because a bookmark is saved on purpose, not recorded; a test asserts it. Delete is in the list (swipe, one at a time). `PRIVACY.md` line 20 ("Local app data: …") gets "saved bookmarks" added in BM5, with the site copy that mirrors it. The privacy manifest does not change: no new required-reason API (the file is written with `Data.write(options: .atomic)`, file timestamps are not read), no collected data, no tracking.

**Apple review.** Bookmarks are an ordinary browser feature (guideline 4.2 minimum functionality: it makes the app look more like a browser, not less). No private API, no permission prompt, no new entitlement, no account. Review notes: add one line to the notes field, "Bookmarks are saved on the device only; Page menu > Add Bookmark, then Page menu > Bookmarks." One build, no flag, nothing hidden. Also update the App Store privacy answer text only if the answers list "browsing history stored on device": bookmarks fall under the same line.

## 9. Build tasks (each at most 300 production lines; tests first, on the same branch)

Each task starts with its failing tests and an edge-case list, then the code that turns them green. Proof of each is the raw output of a named run through `scripts/remote-test.sh`. Every task that changes a screen ends with the light, dark, iPhone and iPad shots of section 4.5 for the states it adds. Line counts are production lines, estimated from the files named in section 2.

| # | Task | Production size | Depends on |
|---|---|---|---|
| BM1 | **Store.** `Bookmark` value type and `BookmarkStore` actor: add (new, existing, full), remove, page newest first, prefix lookup for suggestions, atomic file write, decode-failure move-aside, I/O-failure state, cap 2,000, lazy `bookmarkStore()` in `AppModel` and `-dc-bookmarks-file`. **Tests first, on a temp file:** add then reload gives the same list; the same page twice (also differing by fragment) gives one row; the 2,001st is refused; remove; a corrupt file is moved aside and the store starts empty; an unreadable file is never overwritten; a lookup matches title word, host and address prefix, case-insensitively, newest first; concurrent adds keep both. Edge cases: empty title, a very long title (cut at 300 characters), non-web scheme refused, no file yet, a failed write leaves the old file. | about 150 | none |
| BM2 | **Add Bookmark.** The page menu row, `addBookmark()` on the current page, the general toast (`TabClosedToastState` gets an optional action; `TabClosedUndoToast` renders it; all three callers, `ContentView` and the two in `BrowserTabsOverview`, pass the action through), the four results, strings in three languages. BM2 leaves the toast's **View** out until BM3 lands (or BM2 is built after BM3), so the sheet state has one owner. **Tests first:** each store result maps to the right toast; the tab-closed toast and its Undo still behave (existing tests unchanged); a bookmark toast shown over the tab overview never calls `undoCloseTab`; the row is absent on Home and on `about:blank`; a tap on an already saved page changes nothing. UI test: open a page, Add Bookmark, assert the toast. | about 110 | BM1 |
| BM3 | **Bookmarks list.** The sheet (the one owner of the sheet state), menu entry, swipe Delete, Delete All with its confirmation, the inline failed-delete row, empty and unreadable states, accessibility action, AX5 rule, strings. **Tests first:** the list model (order, delete); UI test: save two pages, open the list, delete one, open the other, assert the tab loaded it; AX5 test of section 6. | about 150 | BM1 (BM2 for the UI test) |
| BM4 | **Suggestions.** `BookmarkSuggesting` and `BookmarkSuggestion`, the `.bookmark` row (look, id, VoiceOver label, run action), one lookup task shared with history in `AddressEditState` (published together), `AddressSuggestionsBuilder.merging` takes both lists, both callers (`AddressSuggestionsList.rows`, `PhoneBrowserBar.currentSuggestionRows`) use it, dedupe against site and history rows. **Tests first:** order and limits (6 total, bookmarks 2, history 3), dedupe by page key, nothing already on screen reorders, a draft change drops stale bookmark rows, Return runs the highlighted row from both callers, typing starts one lookup and cancels the previous. Then the typing run of section 7. | about 170 | BM1 |
| BM5 | **Gates and docs.** `scripts/ios-perf.sh` before and after with the seeded file; `device-check.sh --xctrace` typing and launch numbers on the iPhone 13; the Clear-browsing-data-keeps-bookmarks test (once WD3 exists); `ARCHITECTURE.md`, `DEVELOPMENT.md` (`-dc-bookmarks-file`), `PRIVACY.md` line and its site copy, the App Store review-notes line, README link. | about 20 + docs | BM2, BM3, BM4 |

Order: BM1 first; BM2, BM3, BM4 side by side (they touch different files, except the strings catalog); BM5 last. Total about 600 production lines in five builds, none over 300.

## 10. Open questions (each with a recommended answer)

1. **JSON file or SQLite?** Recommended: JSON in an actor (section 8). If a gate in section 7 is missed with 2,000 bookmarks, move to a SQLite file with the same actor API; callers do not change.
2. **A "Remove Bookmark" row in the page menu for a page already saved?** Needs a store lookup when the menu opens and a menu that changes after it is shown. Recommended: no in v1; saving twice is harmless and removal is one swipe in the list.
3. **Sync bookmarks through iCloud?** Today a forum's pin syncs (with the `forums` records) and a web site's pin and all history do not (`CloudSyncEngine.swift:94-98` carries sessions, runs, watched topics, forums and scripts). Recommended: not in v1; sync is a privacy and conflict decision of its own, and a person with two devices sees different lists. The owner may say yes and make it a follow-up task.
4. **Cap of 2,000.** Recommended: 2,000 with the "full" toast; a hard cap keeps the actor array and the file small. Raise it only with a measured number.
5. **Folders.** Recommended: no. A flat, newest-first list, with the address bar as search, is the smallest complete version.
6. **Should the Agent see bookmarks** ("open my saved recipe")? Recommended: no in v1; a new tool is a new thing the person sees and needs its own safety design.
7. **Show bookmarks on Home?** Recommended: no; Home stays sites only (section 3). The list is one tap away in the page menu, also on Home. *Changed by the owner on 2026-12-09: see [design-home-bookmarks.md](design-home-bookmarks.md).*
8. **Left out of v1 to keep builds small (each is a later task if people ask):** search inside the list, Open in New Tab and Copy Link on a row (a context menu), keyboard shortcuts (⌘D, ⌘⌥B; a `keyboardShortcut` inside a `Menu` is unverified), bookmarking a link by long-press. Recommended: ship without; add search first, since a list of hundreds needs it. (Delete All is in v1.)
9. **A forum topic at two post positions is two bookmarks** (the key drops only the fragment). Recommended: accept in v1. Using the site adapter's `topicPageURL` (as history does) would need the tab's site links at add time; not worth the lines until someone asks.
10. **Should Clear browsing data delete `bookmarks.json.corrupt`?** Recommended: no; it is not browsing data. It is one file, replaced by the next corruption.

## 11. Folders, editing, order and search

- **List.** Each level shows its folders, then its bookmarks. A tap on a folder opens it. Bottom bar: **New Folder** and **Edit**. While editing, rows are dragged into order and a tap changes the row. A long press on a row has Open in New Tab, Edit and Delete; swipe Delete stays.
- **Top level.** A bookmark in no folder stands here, newest first. After a reorder by hand that order holds, and new bookmarks come on top. Add Bookmark always saves here.
- **Folders** go up to 10 deep and there can be 1,000. Deleting a folder that holds something asks first and says how many bookmarks go with it.
- **Editor.** Title, address and folder. Only http(s) addresses; an address that another bookmark has is refused. The date stays, so Home shows the same pages in the same order as before.
- **Search** is on the top level and covers everything: each word anywhere in the title or address, and folder names.
- **⌘D** saves the page, as Add Bookmark does.
- **Files.** `bookmarks.json` keeps its form. Folders and order are in `bookmarks.folders.json`: folders with a parent, and the page keys of each folder in order. An older build reads and writes `bookmarks.json` and loses nothing. A page that no folder lists is at the top level, so a lost or broken folder file costs the folders, never a bookmark. It is read with the list, not for Home or launch.

## 12. Import

Settings › Data & privacy › Import Bookmarks: short steps, the system file picker, counts of what would be added, skipped and left out, then the import in one write.

- **Files:** the HTML bookmark file of any browser, or the ZIP that Safari exports. Up to 64 MB unpacked and 50,000 entries. The reader looks at four kinds of tags and runs nothing; only http(s) addresses are taken.
- **The ZIP also holds passwords and payment cards.** The app reads the archive's list of files and then only the bytes of its HTML file; nothing is unpacked to disk. It finds that list from the archive's last 22 bytes. A ZIP with a comment has them elsewhere and is refused as unreadable, because a search for them would read other files. Safari's ZIP is expected to have none (not yet checked on a real export). The page says so, and asks the person to delete the ZIP afterwards.
- **No history.** Apple documents `History.json`, but translates the file names, and the payment cards are a JSON file too. Finding the history would mean opening the cards.
- **Result:** folders are kept, and one with the same name in the same place is used again. Saved addresses are skipped. Imported bookmarks come after the person's own, so Home does not change.
- **Limit:** 5,000 bookmarks (was 2,000). Measured in a Debug build on a cloud Mac's simulator, 2027-01-01, median: suggestion lookup 1.6 ms with 2,000, 3.7 ms with 5,000, 8.0 ms with 10,000 (gate 5 ms); adding one 3.6 and 8.0 ms (gate 30 ms); import of 5,000 takes 18 ms after 0.6 s of reading.

## 13. Export

Settings › Data & privacy › Export Bookmarks opens the share sheet with `WukongMind Bookmarks.html`, the same kind of file that the import reads: folders, titles, addresses and dates. Exported and imported again, nothing is lost. The file is made on the device when the person has chosen where it goes.
