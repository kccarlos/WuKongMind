# Downloads: design (B5)

Status: approved design (DS5, plan phase B5), reviewed with its canvas boards PhoneDownloads (light) and PhoneDownloadsDark in the [design canvas](https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK). The boards have 14 frames, numbered 1-14 below: 1 page menu, 2-4 toast (started, finished, failed), 5 empty sheet, 6 sheet with every row state, 7 swipe action, 8 long-press menu, 9 Quick Look, 10 share sheet only, 11 Files, 12 sheet at AX5, 13 toast at AX5, 14 iPad form sheet. The ASCII below shows the same screens in text; where they differ, the boards win.

Reference screenshots (simulator, iPhone 18 Pro, iOS 27.2, taken by G1's probe, [gaps-b5-b10.md](gaps-b5-b10.md)) are outside the repo, in `/Volumes/Ext/dev/build/wukongmind-downloads-design/`:
`B5-after-tapping-a-zip-link.png` (today: nothing happens), `B5-page-menu.png` (where a Downloads row would go), `B7-B10-share-sheet.png` (the system share sheet), `B8-undo-toast-visible.png` (the toast style a download toast reuses), `B9-B10-settings-root.png` (Settings root).

## 1. What exists today (checked in code)

| What | Where | Effect |
|---|---|---|
| Non-showable MIME types are cancelled | `WukongMind/ForumBrowser.swift:1622-1630`: `decisionHandler(navigationResponse.canShowMIMEType ? .allow : .cancel)` | Tapping a link to a zip, docx or apk-like file fetches it (G1: the server saw the request) and throws it away. No sheet, no toast. |
| Showable MIME types always open inline | same line, `.allow` | A PDF or image sent with `Content-Disposition: attachment` opens in the page; the header is ignored. Not run in G1 (code reading only). |
| No `WKDownload` | `grep` over `WukongMind/` and `WukongMindShare/`: no `WKDownload`, no `WKDownloadDelegate`, no `.download` policy | Nothing to extend. |
| Documents folder is shared and visible in Files | `WukongMind/Info.plist:52,73` (`LSSupportsOpeningDocumentsInPlace`, `UIFileSharingEnabled`) | Anything in `Documents/` shows under "On My iPhone > WukongMind" in Files. |
| Documents folder is also the Agent's workspace root | `WukongMind/AgentWorkspace.swift:56-58` (`defaultRoot` = Documents), `:106` (`resolve`), `:242` (`list`) | The Agent's file tools can read, list, write and overwrite anything in Documents, and `write` checks a 1 GB cap over the whole tree (`:202-204`, `totalSize()` at `:279-287`, `maxTotalBytes` `:26`). A download would be readable and overwritable by the Agent, and a person with about 1 GB of downloads would make every Agent write fail. `SettingsWorkspaceRow.folderSize` (`:718`) would also count downloads as "Agent workspace". See section 7. |
| A Files picker row already points at that folder | `WukongMind/SettingsAssistantPages.swift:674-725` (`SettingsWorkspaceRow`, picker `WorkspaceFilesPicker` at `:639`, `folderSize` at `:718`) | The pattern to reuse for "Show in Files". |
| Page menu | `WukongMind/PhoneBrowserBar.swift:2170-2208`: Back/Forward/Reload/Home palette, Share, Find on Page, then History and Settings | Where a Downloads row goes. |
| Toast | `AppModel.tabClosedToast` (`AppModel.swift:416-420`, 5 s, Undo) and `feedbackToast` (`AppModel+Feedback.swift`, rendered in `SummaryPanel.swift:570-596`) | One toast slot each today; a download toast joins them in one shared slot, newest wins (4.1). |
| Share sheet | `WukongMind/PageShare.swift` (`PageShareSheet`, `UIActivityViewController`) | Reused as is with a file URL. |
| Agent navigation waits on load end | `ForumBrowser.swift:2340-2373` (`finishAgentNavigation`, `agentNavigationDidFail`) | A download response must end the agent's wait with a clear result, not a timeout (section 6). |
| App Store notes say "The app downloads nothing else" | `docs/wukongmind/app-store-review.md:217`, and guideline 5.2.3 row at `:139` | Both change in the last build task (section 8). |

## 2. Who it is for

A person reading a forum or a site who taps an attachment, a PDF, a spreadsheet, a zip, a font, an export, and expects it to land somewhere they can find it, as in Safari. Today it silently fails, which reads as a broken app. Not for: bulk or background downloading, torrents, a download manager with pause queues, media saving (guideline 5.2.3), or the Agent downloading on its own (section 6).

## 3. The smallest version

1. **A response that is not shown becomes a download.** `decidePolicyFor navigationResponse`: if WebKit cannot show the type, or the response has `Content-Disposition: attachment`, return `.download` (iOS 14.5+; the app's floor is far above). Links with the HTML5 `download` attribute arrive through `navigationAction.shouldPerformDownload` and use `.download` in `decidePolicyFor navigationAction`. Everything else is unchanged: a PDF or image *without* the attachment header still opens in the page.
2. **`WKDownloadDelegate`** writes to `Documents/Downloads/<name>`: `decideDestinationUsing` picks a unique name (`name.ext`, `name 2.ext`; the server's `suggestedFilename` with path separators and leading dots removed), `downloadDidFinish` marks it done, `didFailWithError` records the failure and the resume data is dropped (no resume in v1). The partial file is deleted on Failed and on Stopped too (verified in DL2: WebKit writes it straight to the destination in `Documents/Downloads`, so deleting the destination removes it).
3. **A toast** says it started, then finished, with **Open** (see states below).
4. **A Downloads list**, a sheet from the page menu: progress, Open, Share, Show in Files, Delete.
5. **Files app visibility is free** (`UIFileSharingEnabled`): the folder is "Downloads" under WukongMind in Files. No new Info.plist key.

Not in v1: pause and resume, background URLSession (a download stops when the app is suspended; the list says "Stopped" on return, with no toast), download-all, a size limit prompt, renaming in the app (Files does it), folders, saving to Photos, `blob:` and `data:` URLs (open question 6).

## 4. The screens and states

All use existing tokens (`surface`, hairline edge, `radius-lg`, DCMotion with Reduce Motion respected), so light and dark follow the app's theme. No new colour. iPhone and iPad take the same views: the list is a sheet (iPhone: medium and large detents; iPad: the same sheet at its form-sheet size), the toast is at the bottom of the window.

### 4.1 Toast (frames 2-4 and 13)

```
 +----------------------------------------------+
 | [arrow.down.circle]  Downloading report.pdf  |   started: static glyph (no spinner), name
 +----------------------------------------------+
 | [checkmark.circle]  report.pdf        Open   |   finished (stays 5 s, tap Open or the row)
 +----------------------------------------------+
 | [exclamationmark.triangle]  Couldn't download report.pdf   Downloads |   failed (stays 5 s)
 +----------------------------------------------+
```
- Started: shown for 3 s, then leaves; the glyph is static and progress is in the list, not the toast (no live updates on screen while the person reads a page: nothing animates on the page's behalf).
- Colours: the toast is the tab-closed toast's surface (`DCTheme.ink`, `DCTheme.ground` text), and its button (**Open**, **Downloads**) uses the `TabClosedUndoToast.undoGold` pair (light `E8BD55`, dark `8A6200`).
- Finished: 5 s (the same duration as the tab-closed toast), **Open** opens the file (4.4), tapping the toast body opens the list.
- One shared toast slot for downloads, the tab-closed toast and the feedback toast: a newer toast replaces the one showing (newest wins, no stack). The list keeps every download. There is no toast for a stopped download; the list row says it.
- Dismiss: tap, or swipe down. Reduce Motion: fade instead of slide.

### 4.2 Downloads list (frames 5-8, 12 and 14)

Entry: page menu row **Downloads** (`arrow.down.circle`), shown always (so the person can find it before the first download; an empty state explains). It sits above History and Settings in the last section. Title "Downloads", **Done** button.

Row (one element each): file-type glyph (from the UTType: `doc`, `photo`, `doc.zipper`, generic), name (one line, truncates in the middle so the extension stays; at accessibility sizes it wraps to up to 3 lines), caption "Size · host · when" (for example "2.4 MB · example.com · Today 14:02"), and a trailing state:
- **Downloading:** a progress bar under the caption, caption "1.1 of 2.4 MB", a **Cancel** (xmark) button. Unknown total: an indeterminate bar and "1.1 MB".
- **Done:** nothing trailing; the row tap opens the file.
- **Failed or stopped:** caption in the secondary red, "Couldn't download. Tap to try again" (retry re-requests the original URL; no resume). Retry exists only on these rows, which are the only ones that keep a URL; a download that came from a POST stores no URL, so its row has no retry.
- **File missing** (deleted in Files): only the glyph is greyed, the name and caption keep their colours; "File no longer in Downloads"; swipe Delete removes the row.

Actions on a row: swipe trailing **Delete** (red, no confirmation: a download can be fetched again, and the Files app's Delete is the same), and a long-press menu with **Open**, **Share**, **Show in Files**, **Delete**. Above the rows, a **Clear list** button only when there are finished rows: it removes the rows but keeps the files (open question 3).

Empty state: glyph, "No downloads yet", "Files you download from a page are saved on this iPhone, in Files, under WukongMind > Downloads." (iPad: "this iPad").

Sorted newest first. Paged: no. Rows are capped at 200 (oldest finished rows drop off the list, not off disk).

### 4.3 What happens to a PDF or image sent with `Content-Disposition: attachment` (frames 3 and 9)

Safari downloads it, and the author asked for it. So does this design: it becomes a download, with the toast, and **Open** shows it in the Quick Look preview (4.4). A PDF or image without the header opens in the page as today. A person who wants an inline PDF kept can use **Share** on the page (unchanged). Recommended; the alternative (always inline) ignores the site's header and gives no way to keep the file (open question 1).

### 4.4 Open (frames 9 and 10)

**Open** presents `QLPreviewController` in a sheet over the app, for PDF, images, text, Office files, zips' listing and any type Quick Look knows; its toolbar already has Share and Markup. For a type Quick Look cannot show, it presents the share sheet (`UIActivityViewController` with the file URL, so "Open in…" and Save to Files work). Never opens an `.ipa`, `.mobileconfig` or a script in the app: they get the share sheet only and are not auto-run (section 7).

### 4.5 Share and Show in Files (frames 8 and 11)

**Share** is `PageShareSheet` with the file URL as its only item. **Show in Files** opens the Files app at the folder with `shareddocuments://<path>` (to verify in DL4 on the simulator and the iPhone: that the scheme opens Files at the folder; if the system refuses, falls back to `WorkspaceFilesPicker` at the folder, `SettingsAssistantPages.swift:639`, `:706`).

### 4.6 Other states

- **Offline or the server drops mid-way:** row Failed, toast "Couldn't download report.pdf".
- **No space:** WebKit fails the download; the same Failed row, with "Not enough space on this iPhone." in its caption when `NSFileWriteOutOfSpaceError`.
- **App goes to background:** an iOS foreground-only download stops; on return the row shows "Stopped. Tap to try again", without a toast, and the partial file is deleted. No claim of background downloading.
- **Same file twice:** unique name (`report 2.pdf`), never overwrites.
- **Many at once:** each its own row; WebKit runs them in parallel; no cap in v1 beyond the 200 rows.
- **Tab closed or page navigates away while downloading:** the download continues (a `WKDownload` is independent of the page). The model holds the `WKDownload` until it ends or the person cancels it.
- **Agent tabs:** same behaviour (section 6). Private browsing is out of this plan.

## 5. Exact English strings

zh-Hans and zh-Hant follow in the build (String Catalog, with the `comment:` each key needs). Each string is a localized key.

| Where | String |
|---|---|
| Page menu row | Downloads |
| Sheet title | Downloads |
| Sheet button | Done |
| Empty title | No downloads yet |
| Empty body | Files you download from a page are saved on this iPhone, in Files, under WukongMind > Downloads. (iPad variant: …on this iPad…) |
| Toast, started | Downloading %@ |
| Toast, done | Downloaded %@ |
| Toast button, done | Open |
| Toast button, failed | Downloads |
| Toast, failed | Couldn't download %@ |
| Row caption, active, known total | %1$@ of %2$@ |
| Row caption, active, unknown total | %@ so far |
| Row caption, done | %1$@ · %2$@ · %3$@ (size, host, relative date) |
| Row, failed | Couldn't download. Tap to try again. |
| Row, stopped | Stopped. Tap to try again. |
| Row, no space | Not enough space on this iPhone. |
| Row, file gone | File no longer in Downloads |
| Cancel button (accessibility label) | Cancel download |
| Row actions | Open · Share · Show in Files · Delete |
| List button | Clear list |
| Accessibility action on a failed row | Try again |
| Agent result for a download (section 6) | The link started a file download (%@) instead of a page. It was saved to Downloads. |

## 6. The Agent

A link the Agent clicks that turns into a download must not hang until the navigation timeout. `decidePolicyFor navigationResponse` returning `.download` ends the wait: `finishAgentNavigation(.intercepted(message, url))` (the same ending the userscript link uses, `ForumBrowser.swift:1644-1646`) with the last string in section 5, so the model learns what happened. A navigation starts at most one download for the Agent: a second download response in the same navigation is cancelled without a row, so a page cannot flood the folder while the Agent waits. The Agent has **no tool to start, open or read downloads**; the file is on disk for the person. (Agent file tools and Downloads: section 7.) This keeps the extension's rule of nothing new for the model to be tricked into.

## 7. Privacy and safety

- **Everything stays on the device.** No upload, no analytics, no third party. The list is a small JSON in Application Support (`downloads.json`: name, source URL, size, date, state; no cookies, no file contents), written when a download ends or the list changes, never at launch, with a file data-protection class (`completeUntilFirstUserAuthentication`). It is not synced and not in `state.json`. The source URL may hold a token, so it is not shown in the UI beyond the host, it is dropped as soon as a download finishes (only failed and stopped rows keep it, for retry), and "Clear list" removes the rows.
- **Cookies and sign-in:** `WKDownload` uses the web view's own data store, so a download behind a sign-in works and nothing is copied.
- **Not readable, writable or counted by the Agent workspace.** The Agent workspace root is Documents. Build task DL1 makes `AgentWorkspace.resolve` refuse `Downloads/` for every operation (read, list, write, append), so a prompt-injected page cannot make the model read a file the person fetched, nor overwrite or plant a file the person will open from the list or Files. `list()` leaves `Downloads/` out of its enumeration (root, recursive or not), so `file_list("", recursive: true)` never shows a downloaded file's name or size; `totalSize()` (the 1 GB cap) and `SettingsWorkspaceRow.folderSize` skip `Downloads/`, so downloads never make Agent writes fail and are not shown as workspace size. Tests: read, list, write and append into `Downloads`, `downloads/../Downloads` and a symlink are refused; `list("", recursive: true)` and `list("")` return no `Downloads/` entries; a write still succeeds with `Downloads/` over the cap; the refusal matches case-insensitively (`downloads` and `Downloads`, as the file system may); `folderSize` ignores it. This is a security choice, recommended (open question 4).
- **Never auto-opened, never executed.** A download only starts from a link the person tapped or the Agent clicked (which asks first for the same actions it does today). No `.mobileconfig`, `.ipa`, script or HTML is rendered or run by the app; Quick Look is the only viewer and HTML is sent to the share sheet instead.
- **Filename safety:** path separators, `..`, leading dots, control characters and names over 120 characters are removed or shortened before the file is created; the destination is built with `appendingPathComponent` on a fixed folder and checked to stay inside it (a test with `../../state.json`).
- **Extension of the file is from the server's name and MIME type; no sniffing.**

## 8. Apple review notes

- **5.2.3** (downloading media from third parties): the app is a general browser, like Safari. The page menu has no "download this video" button; downloads start from links the site offers. Say this in the review note. `GM_download` stays refused (`GMBridge.swift:166-169`).
- **2.5.2** (no downloaded code that changes features): downloaded files are only stored and handed to Quick Look or the share sheet; nothing is executed or installed by the app. Userscripts keep their own import flow (`ScriptImporter`), checked first so a `.user.js` link is still intercepted before it can become a download.
- **5.1.1** privacy: nothing leaves the device; no new permission string. `UIFileSharingEnabled` is already declared and is why Files shows the folder.
- **App Store text change:** `app-store-review.md:217` ("The app downloads nothing else") and the table row at `:139` are updated in the last build task, and the review note explains downloads in two sentences.
- No new entitlement, no background mode, no feature flag, nothing hidden: the page menu row is always visible.

## 9. Accessibility

- **VoiceOver:** each row is one element whose label is the full name (never truncated) plus its state: "report.pdf, 2.4 MB, example.com, today at 2:02 PM"; failed rows say "Failed", "Stopped" or "File no longer in Downloads" instead; active rows add "Downloading, 45 percent" and expose progress as `accessibilityValue` (updates throttled to every 5 %, so VoiceOver is not flooded). Buttons: "Cancel download", "Open", "Share", "Delete", and "Try again" on a failed row, as accessibility actions on the row (so a swipe-free path exists); the toast is announced once with `UIAccessibility.post(.announcement)` ("Downloaded report.pdf"), never repeatedly for progress. The empty state is one element. Toast Open has the label "Open report.pdf".
- **Dynamic Type up to AX5:** text styles only (`.body` name, `.footnote` caption); at accessibility sizes the name wraps to three lines and so does the caption, the glyph stays 28 pt, the progress bar stays under the text, and action buttons move into the long-press menu and the row's accessibility actions (no clipped trailing buttons). The toast grows to up to four lines and keeps a 44 pt tap target for Open. Tested in the build with `.accessibility5` snapshots on iPhone and iPad.
- **Contrast and colour:** state is never colour-only (glyph and text carry it); text uses existing tokens that pass 4.5:1 in light and dark.
- **Reduce Motion:** toast fades, progress bar has no animation beyond the value change. **Hit targets:** at least 44 pt.
- **Keyboard (iPad):** the list is a normal `List`: arrows, Return opens, Delete key removes the focused row.

## 10. Speed budget (hard gate)

| Moment | Cost added | Gate |
|---|---|---|
| App launch | none: no download code runs; `downloads.json` is not read | cold launch median and p95 unchanged (`scripts/ios-perf.sh`, 10 runs before and after, within noise) |
| Page load, navigation, scrolling, typing | one extra check in the response callback, which already runs: `Content-Disposition` header string compare on the main frame response. No new JS, no new message handler, no content script | `scripts/ios-perf.sh --compare` shows load and scroll numbers within noise; a unit test asserts the policy function takes the header and MIME as plain values (no I/O) |
| Agent workspace write | `totalSize()` skips `Downloads/` (it walks the tree on every write today), so downloaded files add no walking cost | a write test with a large `Downloads/` fixture takes as long as without it |
| Page menu opens | one more static row | opens as fast as today |
| Downloads sheet opens | reads `downloads.json` (a few KB) off the main thread when the sheet appears; at most 200 rows | first row visible under 100 ms on the iPhone 13 |
| During a download | progress is observed with `WKDownload.progress` (KVO), copied to the model at most every 250 ms, and only while a download is active and the list or toast is visible | no main-thread work when nothing downloads; `-dc-perf-probe` span shows no frame over 16 ms during a 50 MB download while scrolling a page |

Nothing is loaded at launch. No timer runs when there are no active downloads.

## 11. Build tasks (each at most 300 production lines; tests first, inside each task)

Edge-case list is part of each task: it is written as the failing tests before the code.

| # | Task | Production lines | Failing tests first |
|---|---|---|---|
| DL1 | **`DownloadStore` and filename rules.** The value types (`DownloadRecord`: id, name, sourceURL, size, date, state), `downloads.json` load and save off the main thread (200-row cap), the unique-name and sanitising function, `AgentWorkspace` refusing `Downloads/` for every operation, `list()` (root and recursive) dropping its entries, and `totalSize()` and `folderSize` skipping it. | about 200 | Name tests: `../../state.json`, `.hidden`, empty name, 300-char name, two equal names get `name 2.ext`, emoji, no extension. Store: round trip, cap, corrupt file ignored (no crash, empty list). Workspace: read, list, write and append refused for `Downloads`, `downloads/../Downloads`, symlink; `list("", recursive: true)` shows no Downloads entry; write succeeds with Downloads over the 1 GB cap; `folderSize` skips it. |
| DL2 | **WKDownload wiring.** A `DownloadPolicy` pure function (MIME, header, `shouldPerformDownload` to `.download` or `.allow`), `ForumBrowserModel` conformance to `WKDownloadDelegate`, the destination, finish and fail callbacks, the Agent's intercepted ending, cancel. | about 220 | Policy table: zip, pdf with and without `attachment`, image with `attachment`, `.user.js` stays intercepted, `attachment; filename*=UTF-8''...`. A real download from the in-test local HTTP server (the one G1's probe used) lands in `Documents/Downloads`; a 404 and a dropped connection end Failed; cancel removes the partial file. |
| DL3 | **Downloads sheet and menu row.** The sheet, rows, empty state, swipe (Delete) and long-press actions (Share, Delete; Open and Show in Files join the menu in DL4), **Clear list**, the "Try again" action; page menu row. | about 230 | Row state view-model tests (downloading, done, failed, stopped, missing); UI test: tap a zip link on the local server, open Downloads from the page menu, see the row, delete it, row and file are gone; AX5 snapshot on iPhone and iPad; a VoiceOver label test for the row (full name plus state). |
| DL4 | **Toast, progress, Open and Show in Files.** The shared one-slot toast (started, done, failed; newest wins over the tab-closed and feedback toasts), throttled progress, accessibility announcement, Reduce Motion, and **Open** (Quick Look or share sheet) and **Show in Files** in the row menu and toast. | about 230 | Throttle test (no more than 4 updates a second); toast replaced by a newer download; done toast Open opens the file; announcement fires once; Open picks Quick Look or the share sheet by type (never for `.ipa`, `.mobileconfig`, scripts, HTML); Show in Files opens `shareddocuments://` and falls back to the picker. |
| DL5 | **Docs, strings, review notes.** zh-Hans and zh-Hant for every key in section 5, `app-store-review.md` (5.2.3 row and the line at 217), `DEVELOPMENT.md`, `ARCHITECTURE.md` (Downloads paragraph), `design-unified.md` page-menu lines. | about 60 plus strings | String Catalog completeness test (every key has all three languages); a perf run recorded in the PR: `scripts/ios-perf.sh --compare` output. |

Order: DL1, DL2, then DL3 and DL4 (independent of each other), DL5 last. DL2 can ship with a toast-less minimum (files land in Files) if DL3 slips, but the owner's rule "one App Store build, nothing hidden" means no release until DL3 and DL4 land. Each task: failing tests first, then code, on the same branch; reviews ask "which lines can go?"; proof is the raw output of a named `scripts/remote-test.sh` run and of `scripts/ios-perf.sh`.

## 12. Open questions (with a recommended answer)

1. **An attachment PDF or image downloads instead of opening inline.** Recommended: yes (the site asked for it; the toast's Open previews it at once). Alternative: ignore the header; rejected because the person cannot keep the file.
2. **Where the list lives:** page menu row, a sheet. Alternative: Settings. Recommended: page menu (a download is a page action; Settings is for choices, and nothing here is a setting). No Settings row in v1.
3. **Clear list keeps files.** Recommended: yes; deleting files is only the explicit Delete action.
4. **Agent cannot read Downloads.** Recommended: yes (prompt injection: a page can make a person download a file with instructions in it). A person who wants the Agent to use a file moves it in Files.
5. **Resume and background downloads.** Recommended: no in v1; both need `URLSession` background configuration, new entitlements to reason about and more code than the 300-line budget. Say "Stopped" honestly instead.
6. **`blob:` and `data:` downloads** (generated by page JavaScript, common in web apps that export CSV). `WKDownload` does not start from these through the response callback. Recommended: not in v1; add a follow-up after seeing if people hit it. (Check on device in DL2 and record the result in the PR.)
7. **A size warning for very large files** (over 500 MB). Recommended: no; Safari has none, and the list has Cancel.
8. **Show in Files uses `shareddocuments://`.** Recommended: yes with the picker fallback; verify on the simulator in DL4 (it opens Files at the folder) and on the iPhone via `scripts/device-check.sh`.
