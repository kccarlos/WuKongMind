# Gaps B5 and B7 to B10: what the running app does today

Plan phase B says B5 to B10 came from a code search, not from using the app. This page checks each
gap in the running app (iPhone 18 Pro simulator, iOS 27.2, Debug build, main at `a0d02875`).
No app code changed. B6 is not part of this task.

## How it was checked

`WukongMindUITests/GapsB5B10ProbeTests.swift` (4 tests) tries each path the way a person would:
tap a link, open the page menu, long-press the Tabs button and a Home tile, open the share sheet,
open Settings. It records every button and text on screen plus a screenshot, and asserts the gap
(so when a feature lands, the assertion fails and this page is due an update). The only other test
change is a `/gaps` page and a `/file.zip` route (`Content-Type: application/zip`,
`Content-Disposition: attachment`) in `FixtureSpaForumServer.swift`.

Proof, raw output of the named run (`scripts/remote-test.sh test -only-testing:WukongMindUITests/GapsB5B10ProbeTests`,
on the Mac mini; `GAP-PROBE` lines in `run.log` hold the on-screen labels):

```
Test Case '-[WukongMindUITests.GapsB5B10ProbeTests testB5DownloadLinkDoesNothingAndNothingListsDownloads]' passed (22.782 seconds).
Test Case '-[WukongMindUITests.GapsB5B10ProbeTests testB7NoBookmarksInMenuShareSheetOrHome]' passed (30.739 seconds).
Test Case '-[WukongMindUITests.GapsB5B10ProbeTests testB8ClosedTabCanOnlyBeUndoneForFiveSeconds]' passed (20.479 seconds).
Test Case '-[WukongMindUITests.GapsB5B10ProbeTests testB9B10NoDesktopSiteTextSizeOrPrintInMenusOrSettings]' passed (30.110 seconds).
	 Executed 4 tests, with 0 failures (0 unexpected) in 104.111 (104.130) seconds
```

Screenshots (downscaled) are in [gaps-b5-b10/](gaps-b5-b10/).

## Verdicts

| Item | Verdict | Evidence in the running app | Code that backs it |
|---|---|---|---|
| **B5** Downloads (WKDownload to Files, with a list) | **missing** | Tapping a link to a `application/zip` attachment does nothing a person can see: the page stays as it was, no sheet, no toast, no progress. The server did receive the request (`requestCount(forPath: "/file.zip") > 0`), so the file is fetched and thrown away. The page menu (Home, Share, Find on Page, History, Settings) and Settings root have no Downloads entry. Screenshots: [after the tap](gaps-b5-b10/B5-after-tapping-a-zip-link.png), [page menu](gaps-b5-b10/B5-page-menu.png). | `WukongMind/ForumBrowser.swift:1622-1630`: `decisionHandler(navigationResponse.canShowMIMEType ? .allow : .cancel)`. No `WKDownload`, `navigationResponse … .download` or `WKDownloadDelegate` anywhere in `WukongMind/` or `WukongMindShare/`. The only file picker is the import picker in `SettingsAssistantPages.swift:647`. |
| **B7** Bookmarks / favourites | **partly there** | Home's Sites grid keeps pinned and most-visited *sites* (origins). Long-pressing a tile offers Pin / Unpin and Remove ([screenshot](gaps-b5-b10/B7-home-tile-long-press.png)). A page cannot be saved: the page menu has no Add Bookmark or Add to Favourites ([screenshot](gaps-b5-b10/B7-page-menu.png)). The share sheet only has the system's actions (Copy, Open in Safari, Add to Reading List, Reminders, Safari, More); "Add to Reading List" is Safari's list, not ours ([screenshot](gaps-b5-b10/B7-B10-share-sheet.png)). | `WukongMind/HomeSites.swift:46` (`HomeSites` ordering), `:174` (`SiteVisitStore.setPinned`); `WukongMind/HomeView.swift:206-226` (Pin / Unpin on a tile); `WukongMind/PhoneBrowserBar.swift:2191-2198` (page menu: Share, Find on Page, nothing else for the page); `WukongMind/PageShare.swift:8-13`. No bookmark model or store exists (`grep -i bookmark` finds only model favourites in `AppModel+Models.swift`). |
| **B8** Reopen closed tabs | **partly there** | Closing a tab (Tabs long-press → Close This Tab, or the overview's close) shows a "Tab closed." toast with Undo ([screenshot](gaps-b5-b10/B8-undo-toast-visible.png)). The test waited until the toast was gone (about 5 s). After that the Tabs long-press menu has only New Tab, Close This Tab and the open tabs ([screenshot](gaps-b5-b10/B8-tabs-long-press-menu-after-toast.png)), and the tab overview has nothing to reopen. Only the last closed tab is kept, and only for the toast's lifetime. | `WukongMind/AppModel.swift:418` (one slot, `lastClosedTabSnapshot`), `:1482` (`toastDuration = .seconds(5)`), `:1530-1534` (cleared when the toast ends), `:1541` (`undoCloseTab`); `WukongMind/BrowserTabs.swift:30,501` (`ClosedBrowserTabSnapshot`, `restoreClosedTab`); `WukongMind/BrowserTabsOverview.swift:348-390` (menu without a reopen row). The only tab key commands are ⌃Tab and ⌃⇧Tab (`:1343-1380`), no ⌘⇧T. |
| **B9** Request desktop site, text size per site | **missing** | The page menu and the site submenu (host row) offer only Block Ads on This Site and Open links in apps on this site. Settings root has Models, Agent, Scripts & tools, Sites, Browser, Voice, iCloud Sync, Data & privacy, Help & about; nothing for desktop site or text size. Screenshots: [page menu](gaps-b5-b10/B9-B10-page-menu.png), [site submenu](gaps-b5-b10/B9-site-submenu.png), [Settings](gaps-b5-b10/B9-B10-settings-root.png). | `WukongMind/LinkPolicy.swift:118-131` (one fixed Safari user agent: mobile on iPhone, Macintosh on iPad) set at `WukongMind/ForumBrowser.swift:673`. No `preferredContentMode`, `pageZoom`, `textZoom` or `-webkit-text-size-adjust` in `WukongMind/`. The per-site pattern to reuse is `appLinkSiteOverrides` (`LinkPolicy.swift:137-149`, shown in the site submenu by `AppLinkMenuItems`, `PhoneBrowserBar.swift:1855`). |
| **B10** Print / save as PDF | **missing** | The page menu has no Print or PDF row. The share sheet shows Copy, Open in Safari, Add to Reading List, Reminders, Safari and More; no Print or Save as PDF is visible ([screenshot](gaps-b5-b10/B7-B10-share-sheet.png)). What "More" holds was not opened, so whether iOS adds a system Print for the shared `WKWebView` there is unverified. | No `UIPrintInteractionController`, `viewPrintFormatter`, `createPDF` or `pdf(configuration:)` anywhere in `WukongMind/`. `WukongMind/PageShare.swift:12` hands the `WKWebView` itself to the share sheet. |

## For the partly-there rows

- **B7 is missing:** a page-level bookmark (URL, title, date) with its own store; an Add Bookmark row in the page menu (the Home pin is only reachable from Home); a list to open and delete from (Home's grid is capped at 11 tiles); bookmarks in address-bar suggestions (`AddressSuggestions.swift:147` only matches `HomeSites`). Reuse: `HomeSites`' pin store and tile UI fit the *site* case; they do not hold pages.
- **B8 is missing:** more than one closed tab, and any way back after the 5-second toast: a Recently Closed list (Tabs long-press menu or overview) and ⌘⇧T on iPad keyboards. `ClosedBrowserTabSnapshot` already carries what a restore needs, so the gap is keeping a short list instead of one slot. Closing a tab already archives its conversation to History, so a restore must keep undoing that (see `undoCloseTab`).

## Not checked

- Real device (iPhone 13): not touched; this page is simulator evidence only.
- B5: an attachment with a MIME type WebKit can show (PDF, image) with `Content-Disposition: attachment`. By the code above it opens inline, not as a download; not run.
- iPad layout: the page menu is the same view, so no separate run.
- Info.plist already has `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` (`WukongMind/Info.plist`), so files written to the app's Documents directory would show in Files; this matters for B5's "to Files" design, not for the verdict.
