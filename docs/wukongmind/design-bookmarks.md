# Bookmarks: design (B7)

Status: proposal (DS7, plan phase B7; follows G1's [gaps page](gaps-b5-b10.md)). Design only; no app code. Nothing here is built until the owner approves the screens. The screens are described and drawn in text below; the design canvas and PNG render are a separate step the owner can ask for after the first read.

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
| Home pins: `SiteVisit.isPinned`, `SiteVisitStore.setPinned` | `WukongMind/HomeSites.swift:36-37`, `:174` | Pins are per site, inside a 200-row `UserDefaults` JSON (`maximumSites = 200`, `:132`) that is read whole at init. Not a place for pages: it would grow the launch read and prune pages away. |
| Home tiles order and cap | `HomeSites.tiles` `:54`, `limit = 11` `:48` | Home shows at most 11 tiles: no room for pages. |
| Pin and Unpin on a tile | `WukongMind/HomeView.swift:206-226` (long-press menu, `togglePin`) | The pin gesture stays as it is. |
| Page menu | `WukongMind/PhoneBrowserBar.swift:2189-2207`: page section, then Share and Find on Page (only `if let pageURL`), then a section with History and Settings | Add Bookmark joins the `pageURL` group; Bookmarks joins the History and Settings section. |
| Address-bar suggestions | `WukongMind/AddressSuggestions.swift:96-109` (`AddressSuggestionRow`: action, site, history), `:114-115` (limit 6, history 3), `:120` (`merging`), `:133` (`rows`, sites only through `HomeSites.matches`), `:189` (`AddressSuggestionsList.rows`) | Sites are matched synchronously per keystroke; history rows arrive from an async lookup (`AddressEditState.lookUpHistory`, `:17-30`) and are merged after the rows already on screen. Bookmarks follow the history pattern. |
| The second caller of suggestion rows | `PhoneBrowserBar.currentSuggestionRows` ([design-page-history.md](design-page-history.md) section 6) | Both callers must see the same array, or Return runs another row than the one highlighted. Same rule for bookmarks. |
| A background-actor store opened lazily | `HistoryStore` (`WukongMind/HistoryStore.swift:61`), created on first use by `AppModel.historyStore()` (`WukongMind/AppModel.swift:2678`; "creating it opens nothing") | The pattern to copy for `BookmarkStore`. |
| Page key (URL without fragment, forum post position collapsed) | `HistoryPageKey.of` (`WukongMind/HistoryRecording.swift:7-9`) | One bookmark per page. |
| Panels | `PanelRoute` (`AppModel.swift:54`: topic, history); History's segments (`HistoryView.swift:7-8`: all, summaries, asks, watching) | Bookmarks is not an AI item, so it does not become a History segment (section 4). |
| Share sheet | `WukongMind/PageShare.swift:8-13` | iOS's "Add to Reading List" there is Safari's list, not ours. Unchanged. |
| Privacy manifest | `WukongMind/PrivacyInfo.xcprivacy` (no tracking, no collected data; UserDefaults and file timestamp reasons declared) | Bookmarks add no required-reason API (section 8). |

Reference screenshots of the closest existing screens (iPhone 18 Pro simulator, iOS 27.2, light, from G1's run) are outside the repo in `/Volumes/Ext/dev/build/wukongmind-design-bookmarks/` on the Mac that ran this task: `page-menu.png` (where Add Bookmark and Bookmarks go), `home-tile-long-press.png` (the pin gesture), `share-sheet.png` (what the system already offers). Not taken: a dark or iPad shot, the History list and the address-bar suggestions on a simulator (the build needs the Mac mini for a screen the design does not change); the build tasks add them (BM3 and BM4 each end with light, dark, iPhone and iPad screenshots of the real screen).

## 3. How bookmarks relate to Home pins (no duplicates)

| | Home pin | Bookmark |
|---|---|---|
| Saves | a **site** (`scheme://host`) | a **page** (URL, title, date added) |
| Shown | Home's Sites grid (11 tiles) | the Bookmarks list; address-bar suggestions |
| Made from | Home tile long-press: Pin | page menu: Add Bookmark |
| Store | `SiteVisitStore` (UserDefaults JSON) | `BookmarkStore` (own file) |

Rules, so the two never overlap:
1. **Add Bookmark never pins, and Pin never bookmarks.** Two separate gestures, two separate stores. Nothing is copied from one to the other.
2. A bookmark whose page is a site's front page (path `/`, no query) is still a bookmark. In address-bar suggestions the bookmark row is **dropped when a site row for the same site is already showing**, and a bookmark row wins over a history row for the same page (dedupe by page key), so a person never sees the same destination twice.
3. Removing a Home tile or "forgetting" a site (PH6) does not delete bookmarks, and deleting a bookmark never unpins a site.

## 4. The screens

All native: a menu row, a sheet with a `List`, a toast. Light and dark use the existing `DCTheme` tokens; no new colour, no custom icon.

### 4.1 Page menu (iPhone and iPad)

```
 [ back  fwd  reload  home ]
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
- **Bookmarks** (icon `book`) is always shown, also on Home, so the list is reachable from an empty tab. Identifier `menuBookmarks`.
- The menu is not refreshed while open, so the row always says "Add Bookmark"; saving a page that is already saved does not duplicate it (section 4.3). No "Remove Bookmark" in the menu: deleting happens in the list (open question 2).
- iPad: the same menu, same rows.

### 4.2 Bookmarks list (a sheet)

```
 Bookmarks                      Done
 [ 🔍 Search bookmarks ]
 12 bookmarks
 ┌──────────────────────────────┐
 │ ◉  How the allocator works   │   icon (site icon), title, host
 │    blog.example.com          │   (`ForumIcon`, as the history row)
 ├──────────────────────────────┤
 │ ◉  Roast chicken, the long…  │
 │    recipes.example.org       │
 └──────────────────────────────┘
```
- Opens as a sheet from the menu: `.medium` and `.large` detents on iPhone, a form sheet on iPad. Newest first. A lazy `List` of value rows.
- **Tap** opens the page in the current tab and closes the sheet. **Context menu** (long-press): Open, Open in New Tab, Copy Link, Delete. **Swipe** from the trailing edge: Delete (red); the first full swipe deletes. Delete shows the toast "Bookmark deleted." with **Undo** (the same toast as "Tab closed.", `AppModel.swift:1482`).
- Search field filters the loaded list by title and address, in memory (no request to the store per keystroke beyond the filter).
- **Delete All Bookmarks…** is the last row, red, only when there are two or more. Alert: "Delete 12 bookmarks?" / "It can't be undone." **Delete** / **Cancel**.
- Rows read the stored title; a row with no title shows the host.
- States: **loading** (a spinner row if the file takes longer than 150 ms; normally the list is there on the first frame); **empty** ("No bookmarks yet" with the hint "Open a page, then choose Add Bookmark in the page menu."); **no results** ("No results for “x”"); **unreadable** ("Couldn't open your bookmarks." and a **Try again** button; the file is kept, never overwritten while it cannot be read).

### 4.3 Saving a page (the toast)

| Case | Result | Toast |
|---|---|---|
| New page | saved with the page title (host if empty), URL, now | "Bookmark added." **View** (opens the list) |
| Already saved | nothing changes (date and title stay) | "Already in Bookmarks." |
| List full (2,000) | not saved | "Bookmarks are full. Delete one to add another." |
| Write failed | not saved | "Couldn't save the bookmark." |

Addresses saved: `http` and `https` pages only (not `about:blank`, not the app's own Home). The saved address is the page's current URL; two addresses that differ only by fragment or forum post position are one bookmark (`HistoryPageKey`).

### 4.4 Address-bar suggestions

A bookmark row looks like the history row (icon, title, host) with a small `bookmark.fill` mark after the title, so a person can tell a saved page from a visited one. Order: classified actions, sites, **bookmarks (at most 2)**, history (at most 3), total still 6, nothing already on screen reorders. Matching: a typed prefix of the title's words, of the host (without `www.`) or of the address without its scheme, case-insensitive; newest first. Tapping opens the page. Identifier `addressSuggestion-bookmark-<url>`.

### 4.5 iPad and keyboards

Same sheet and menu rows. ⌘D adds a bookmark (iPad keyboards; one `keyboardShortcut`, on the same Add Bookmark button), ⌘⌥B opens the list. Pointer: hover highlight on rows, as History.

## 5. Strings (exact English; zh-Hans and zh-Hant follow in the build, all three languages in `Localizable.xcstrings`)

| Key | English | Comment for translators |
|---|---|---|
| menu add | Add Bookmark | Page menu: save this page |
| menu list | Bookmarks | Page menu: open the list of saved pages |
| list title | Bookmarks | Sheet title |
| done | Done | (existing key) |
| search | Search bookmarks | Search field prompt |
| count | %lld bookmarks | Header; plural variants one / other |
| empty title | No bookmarks yet | |
| empty hint | Open a page, then choose Add Bookmark in the page menu. | |
| no results | No results for “%@” | |
| unreadable | Couldn't open your bookmarks. | |
| retry | Try again | (existing key) |
| added | Bookmark added. | Toast |
| view | View | Toast action |
| exists | Already in Bookmarks. | Toast |
| full | Bookmarks are full. Delete one to add another. | Toast |
| failed | Couldn't save the bookmark. | Toast |
| open | Open | Context menu |
| open new | Open in New Tab | (existing key if present) |
| copy | Copy Link | (existing key if present) |
| delete | Delete | |
| deleted | Bookmark deleted. | Toast; action **Undo** (existing) |
| delete all | Delete All Bookmarks… | |
| delete all alert | Delete %lld bookmarks? / It can't be undone. | Buttons Delete, Cancel |
| VO suggestion | Open %@, bookmark, %@ | VoiceOver: title, then host |

## 6. Accessibility

- **VoiceOver:** each list row is one element: label = title (or host), value = host, trait button; actions "Open in New Tab", "Copy Link", "Delete" (as `.accessibilityAction(named:)`, the pattern of Home's tile, `HomeView.swift:206-207`). A suggestion row reads "Open <title>, bookmark, <host>". The menu rows have text labels, decorative icons are hidden. The toast is announced when it appears (the existing toast path). The count header is a header trait. When a row is deleted, focus moves to the next row, or to the search field when the list is empty.
- **Dynamic Type up to AX5:** text styles only (`.body` title, `.caption` host). At accessibility sizes the row stacks (icon above text, the title wraps to three lines, the host to two); the swipe and context actions stay; no truncation of the Delete button. The sheet opens at `.large` when an accessibility size is on. Checked at AX5 on iPhone SE-width and iPad.
- Contrast: system colours, red for destructive only with text next to it; the bookmark mark in suggestions is also in the VoiceOver label, never colour alone.
- Reduce Motion: no custom animation (system list deletion only). Hit targets 44 pt (system rows).
- Keyboard and Full Keyboard Access: every action is reachable by the menu or the shortcuts in 4.5.

## 7. Speed budget

Principle: **nothing of this design runs until the person asks.** The bookmark file is not opened at launch, on a page load, on navigation, while scrolling, or when the page menu opens.

| Where | Cost | Gate |
|---|---|---|
| Launch | none: `BookmarkStore` is created on first use (like `historyStore()`, `AppModel.swift:2678`), and creating it opens nothing | cold-launch median and p95, 10 runs, before and after, `scripts/ios-perf.sh`: median within +5 ms of baseline, also with a seeded 2,000-bookmark file |
| Page load, navigation, scrolling | none: no `WKNavigationDelegate` or script code is added; a page is not looked up to see if it is bookmarked | content-script and navigation specs unchanged; no new `PerfProbe.hit` on those paths |
| Page menu opens | two static rows; no store access | the menu builds as fast as today (`PerfProbe` span) |
| Add Bookmark (a tap) | one actor call: key the URL, insert, atomic write of the file, off the main thread; the main thread only sends and awaits the result for a toast | main-thread cost under 1 ms; the 2,000-row write under 30 ms on the iPhone (recorded) |
| Bookmarks list opens (a tap) | one actor call loads the file (about 400 KB at the cap) and returns value rows; the first frame has rows | first rows visible under 200 ms for 2,000 on the iPhone |
| Typing in the address bar | bookmarks are looked up in the **same single task** as history (`lookUpHistory`, cancel and replace), from the actor's in-memory array; the file is read when the bar gains focus (`warmUp`), not at launch; the synchronous rows are untouched, so row 1 never waits | main-thread median per keystroke not more than +1 ms vs baseline; `AddressSuggestionsList.body` count per keystroke unchanged; lookup p95 under 5 ms at 2,000 bookmarks |
| Memory | the array lives in the actor after first use (about 1 MB at the cap) | recorded, no gate |

Measured by `scripts/ios-perf.sh` (simulator, browsing perf UI test) and, for the numbers a person would feel, `scripts/device-check.sh --xctrace` on the iPhone 13 (never `devicectl`). Seeded bookmark data comes from a DEBUG launch argument `-dc-bookmarks-file <path>`, like `-dc-history-file`. Simulator numbers are noisy and faster than a phone; gates are taken from the iPhone. If any gate is missed, the build does not merge and the design changes (a bigger lookup moves to SQLite, open question 1).

## 8. Storage, privacy, and Apple review notes

**Store: one JSON file, `bookmarks.json`, next to `state.json` in Application Support/WukongMind, owned by an actor.** Fields per bookmark: `url`, `title`, `addedAt`. At most 2,000 (about 400 KB). Writes are atomic (temp file then rename), with file protection `completeUntilFirstUserAuthentication`; the file is in the device backup. A file that fails to decode is moved to `bookmarks.json.corrupt` (one copy) and the list shows the unreadable state; nothing writes over it until the person taps Try again or deletes it.

| Option | Verdict |
|---|---|
| Add a bookmark list to `SiteVisitStore` or `state.json` | Rejected: read whole at launch, and pruned (200 sites). Owner rule: nothing new at launch. |
| Put a `bookmark` table into `history.sqlite` | Rejected: Clear browsing data and "delete all history" must never touch bookmarks, and a corrupt history file is moved aside (design-page-history section 2). Different life cycle, different file. |
| **A small JSON file in an actor** | Chosen: bounded size, no schema, no SQL, about 120 lines, loaded only when used, matched in memory in under a millisecond. |
| A second SQLite file | Not needed at 2,000 rows; it is the fallback if a gate in section 7 is missed. |

**Privacy.** Local to the device. Not sent anywhere, not in analytics, not in AI prompts (the Agent has no bookmark tool; open question 6), not in iCloud sync (open question 3). The list shows the titles and addresses of pages the person chose to save, so it is as sensitive as History: it is in the device backup like `state.json`. **Clear browsing data** (WD3, [design-website-data.md](design-website-data.md)) and History's Clear never delete bookmarks, because a bookmark is saved on purpose, not recorded; a test asserts it. Delete is in the list (one, all). The privacy manifest does not change: no new required-reason API (the file is written with `Data.write(options: .atomic)`, file timestamps are not read), no collected data, no tracking.

**Apple review.** Bookmarks are an ordinary browser feature (guideline 4.2 minimum functionality: it makes the app look more like a browser, not less). No private API, no permission prompt, no new entitlement, no account. Review notes: add one line to the notes field, "Bookmarks are saved on the device only; Page menu > Add Bookmark, then Page menu > Bookmarks." One build, no flag, nothing hidden. Also update the App Store privacy answer text only if the answers list "browsing history stored on device": bookmarks fall under the same line.

## 9. Build tasks (each at most 300 production lines; tests first, on the same branch)

Each task starts with its failing tests and an edge-case list, then the code that turns them green. Proof of each is the raw output of a named run through `scripts/remote-test.sh`. Every task that changes a screen ends with light, dark, iPhone and iPad screenshots of the real screen.

| # | Task | Production size | Depends on |
|---|---|---|---|
| BM1 | **Store.** `Bookmark` value type and `BookmarkStore` actor: add (returns new, existing, full), remove, remove all, page (newest first), prefix lookup for suggestions, atomic file write, corrupt-file handling, cap 2,000, lazy creation in `AppModel` (`bookmarkStore()`), `-dc-bookmarks-file`. **Tests first, on a temp file:** add then reload gives the same list; the same page twice gives one row, also with a different fragment; the 2,001st is refused; remove and remove-all; a corrupt file is moved aside and never overwritten; a lookup matches title word, host and address prefix, case-insensitively, newest first; concurrent adds keep both. Edge cases: empty title, a very long title (cut at 300 characters), non-web scheme refused, no file yet, a write that fails leaves the old file. | about 150 | none |
| BM2 | **Add Bookmark.** The page menu row (with ⌘D), the `addBookmark()` action on the browser's current page, the four toast results, strings in all three languages for rows and toasts. **Tests first:** the action maps each store result to the right toast; the row is absent on Home and on `about:blank`; a tap on an already saved page changes nothing. UI test: open a page, Add Bookmark, assert the toast. | about 90 | BM1 |
| BM3 | **Bookmarks list.** The sheet, menu entry (⌘⌥B), search, swipe and context-menu actions, delete with Undo, Delete All alert, the four states, accessibility actions, strings. **Tests first:** the list model (filtering, delete, undo restores position and date, delete-all count in the alert); UI test: save two pages, open the list, search, delete one, undo, open one, assert the tab loaded it. AX5 and VoiceOver label checks. | about 260 | BM1 (BM2 for the UI test, can land in either order) |
| BM4 | **Suggestions.** `BookmarkSuggesting` protocol and `BookmarkSuggestion`, the `.bookmark` row (look, id, VoiceOver label, run action), one lookup task shared with history in `AddressEditState` (published together), `AddressSuggestionsBuilder.merging` takes both lists, both callers (`AddressSuggestionsList.rows` and `PhoneBrowserBar.currentSuggestionRows`) use it, dedupe against site rows and history rows. **Tests first:** order and limits (6 total, bookmarks 2, history 3), dedupe by page key, nothing already on screen reorders, a draft change drops stale bookmark rows, Return runs the highlighted row in both callers; typing starts one lookup and cancels the previous. Then the typing and launch gates in section 7. | about 170 | BM1 |
| BM5 | **Gates and docs.** `scripts/ios-perf.sh` before and after with the seeded file; `device-check.sh --xctrace` typing and launch numbers on the iPhone 13; Clear-browsing-data-keeps-bookmarks test (once WD3 exists); `ARCHITECTURE.md` paragraph, `DEVELOPMENT.md` launch argument, App Store review notes line, README link. | about 40 + docs | BM2, BM3, BM4 |

Order: BM1 first; BM2, BM3, BM4 side by side (they touch different files, except the strings catalog); BM5 last. Total about 710 production lines in five builds.

## 10. Open questions (each with a recommended answer)

1. **JSON file or SQLite?** Recommended: JSON in an actor (section 8). If a gate in section 7 is missed with 2,000 bookmarks, move to a SQLite file with the same actor API (the callers do not change).
2. **A "Remove Bookmark" row in the page menu for a page already saved?** Needs a store lookup when the menu opens and a menu that changes after it is shown. Recommended: no in v1; saving twice is harmless and removal is one swipe in the list.
3. **Sync bookmarks through iCloud?** Recommended: no in v1 (history and Home pins are device-local; sync is a privacy and conflict decision of its own). A person with two devices sees different lists; say so in Settings > iCloud Sync only when sync is designed. The owner may say yes and make it a follow-up task.
4. **Cap of 2,000.** Recommended: 2,000 with the "full" toast; a person with more is rare, and a hard cap keeps the actor array and the file small. Raise it only with a measured number.
5. **Folders.** Recommended: no. A flat, searchable, newest-first list is the smallest complete version; search covers finding. Folders are a later design if people ask.
6. **Should the Agent see bookmarks** ("open my saved recipe")? Recommended: no in v1; a new tool is a new thing the person sees and needs its own safety design.
7. **Show bookmarks on Home?** Recommended: no; Home stays sites only (section 3). The list is one tap away in the page menu, also on Home.
8. **Bookmark a link from the page (long-press a link)?** Recommended: not in v1; it needs the web view's context-menu hook and a title fetch. The page menu covers the saved-page case.
