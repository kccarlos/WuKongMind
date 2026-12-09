# Print and Save as PDF: design

Status: **design reviewed; P1 (Print in the page share sheet) and P2 (Save as PDF, long pages cut into pages of at most 14,400 pt and merged) built** (task DS10, plan phase B10; follows [gaps-b5-b10.md](gaps-b5-b10.md), which found Print and PDF missing). Boards: [PhonePrintPdf and PhonePrintPdfDark](https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK) (frames 4, 5 and 12 are P1). The design review moved Print into the page share sheet and dropped the Print menu row.

Owner rules this design follows (plan phase B): design first for anything the person sees, approved before any build. **Speed is a hard gate:** nothing new runs on page load, navigation, scrolling, typing or launch unless a measured number shows it costs nothing a person would feel. **Tests first**, inside each task, never weakening an assertion. **Smallest complete change**; each review asks "which lines can go?". **One App Store build, no flags, nothing hidden.** Proof is the raw output of a named run.

Reference screenshots (simulator, iPhone 18 Pro, iOS 27.2, Debug, main at `5dcd9cbf`) are outside the repo, on the Mac that ran this task, in `/Volumes/Ext/dev/build/wukongmind-print-pdf/`: `01-page-menu-iphone.png`, `02-share-sheet-iphone.png`, `03-share-sheet-more-tapped-iphone.png`, `04-share-sheet-large-detent-iphone.png`, and `run.log` (the `PRINT-PROBE` lines list every label on screen). iPad and dark-mode captures were not taken: the page menu is the same view on both (gaps-b5-b10.md, "Not checked") and the new rows are system `Button` rows.

## 1. What exists today

| Where | What | Code |
|---|---|---|
| Page menu | Rows for a loaded page: Share, Find on Page; then History, Settings. No Print, no PDF. The rows show only when `pageURL` is set (not on Home) | `WukongMind/PhoneBrowserBar.swift:2157` (`pageURL`), `:2191-2198` (Share, Find on Page), `:2315-2333` (`pageSection`: Watch, Translate) |
| Share | `PageShareSheet` is a plain `UIActivityViewController` with `applicationActivities: nil`. Items: `PageShareLink` (the URL, title as subject) and the `WKWebView` itself (for "Add to Home Screen") | `WukongMind/PageShare.swift:8-13`, `:43-51`; shown as a sheet, detents medium and large, `PhoneBrowserBar.swift:2212-2216` |
| Print or PDF code | **None.** No `UIPrintInteractionController`, `viewPrintFormatter`, `createPDF` or `pdf(configuration:)` anywhere in `WukongMind/` | `git grep` of the four names finds nothing |
| Files | `UIFileSharingEnabled` and `LSSupportsOpeningDocumentsInPlace` are set; other exports (scripts, replies) use `ShareLink`/the share sheet, whose "Save to Files" is the system's | `WukongMind/Info.plist`; `ScriptViews.swift:304,1431`; `SummaryPanel.swift:2610` |
| Privacy manifest | File timestamp API already declared (C617.1) | `WukongMind/PrivacyInfo.xcprivacy` |
| Web view | one `WKWebView` per tab; the current one is `browser.existingWebView` (`nil` until the tab has a page) | `WukongMind/ForumBrowser.swift:485` |

### The question the brief asked: does the share sheet already offer Print?

**No.** Checked in the running app (`WukongMindUITests/PrintProbeTests`, a throwaway probe, not committed, run with `scripts/remote-test.sh test -only-testing:WukongMindUITests/PrintProbeTests` on the Mac mini; exit 0, "Test Case ... testShareSheetMore passed"). The sheet for a loaded page shows the app row (Reminders, Safari, Forumind, More) and the action row **Copy, Open in Safari, Add to Reading List** only, in both detents (`02-share-sheet-iphone.png`, `04-share-sheet-large-detent-iphone.png`). The probe looked for a button named "Print" and found none (`run.log`: `print exists: false`). iOS adds its own Print action for printable items (images, PDF files, text), not for a URL or a `WKWebView`; the web view is only there for Add to Home Screen.

Limit of the evidence: the probe's tap on **More** (the app row's overflow, which lists apps, not actions) did not open its list in the out-of-process sheet, so that list was not read (`03-share-sheet-more-tapped-iphone.png` is the sheet after the tap). The action row, where Print would sit, has no overflow and no "Edit Actions" entry in the large detent. Not checked: a real iPhone; a share sheet with a file item (that one does offer Print and Save to Files, which is what section 3 relies on).

**So the system does not cover it on its own. The smallest addition is one share item for Print and one menu row for Save as PDF.**

## 2. Who it is for

Someone reading a page they want to keep or hand over: a receipt, a ticket, a recipe, a forum thread, an article. They want paper (AirPrint), or a file in Files (to attach to an email, keep offline, archive a conversation before it changes). Safari has both; a person who tries the page menu here and finds neither assumes the browser is missing a basic part. Not for: printing the Agent's conversation (it has its own Share), batch printing, PDF of several tabs.

## 3. The smallest addition

1. **Print** lives in the page's share sheet, not the menu. `PageShareItems` adds a `UIActivityItemSource` that returns `webView.viewPrintFormatter()` only for the `.print` activity and `nil` for every other activity, so Copy, Messages and the rest still get only the URL. iOS then shows its own **Print** action. No Print menu row, no `PagePrint.swift`, no ⌘P.
2. **Save as PDF** (menu row under **Share**, SF Symbol `doc.richtext`, same condition as Share: a loaded page, not Home): makes a PDF of the page and opens the share sheet with that file; the person taps **Save to Files** (or AirDrop, Mail, Books, any app that takes a PDF). That share sheet excludes `.print` (the file would otherwise print a second time, from the PDF).

Why a menu row for the PDF and none for Print. The share sheet is where people look for Print, and the system dialog can save a PDF (preview, share button), but few people know it, and the brief names Save as PDF. Why not a Files picker of our own: the share sheet already has Save to Files, Mail and AirDrop, needs no document-picker code, and does not leave files in the app's Documents folder (which `UIFileSharingEnabled` would show in Files).

### Print

- The share sheet's own Print action runs the print flow with the item source's `viewPrintFormatter()`; the app creates no `UIPrintInteractionController`. The job name and output type are the system's defaults; the app sets no `UIPrintInfo` (the board captions for frames 4 and 5 that mention `jobName` and `outputType .general` describe the earlier `PagePrint.swift` design and are stale).
- On iPad the share sheet is a `.sheet` and the print dialog is the system's form sheet from `present(animated:)`; there is nothing to anchor.
- The system owns everything after that: printer picker, copies, page range, preview, "Save as PDF" via the share button. The app adds no screen.
- Pagination, headers and background follow WebKit's print formatter (it uses the page's `@media print` rules). A page that hides content in print CSS prints that way; the doc does not promise "what is on screen".

### Save as PDF

- `webView.pdf(configuration:)` (`WKPDFConfiguration`, `rect = nil`: the whole page). Result: **one tall page** that looks like the page on screen (not paginated). That is the right file for archiving and sharing, and it keeps the on-screen layout; Print is the paginated path.
- Written to one fixed subfolder of `NSTemporaryDirectory()` as `<name>.pdf`, `name` = the page title with `/`, `:` and control characters removed, collapsed spaces, cut to 80 characters; if empty, the host. Then handed to `PageShareSheet` as a file URL item (the same sheet as Share, same detents). The subfolder is emptied in the share sheet's `completionWithItemsHandler` (when it is dismissed, whether or not the person finished) and just before the next save starts. Nothing runs at launch; the system also purges the temporary folder.
- Not paginated, not "reader mode", no header or footer, no URL line added: the PDF is the page.

## 4. Screens and states

There is no new screen of our own. The additions are the system's Print action in the page share sheet, one menu row and, in one case, a small pill.

| State | What the person sees |
|---|---|
| Page menu, loaded page (light, dark; iPhone and iPad) | **Share, Save as PDF, Find on Page** in that order, each a `Label` row like its neighbours (`01-page-menu-iphone.png` shows today's menu, which the new row extends) |
| Page menu on Home, or a tab with no page | No Save as PDF row (same rule as Share) |
| Page share sheet | The action row gains **Print** (system action, board frame 4) |
| Page still loading | Save as PDF is present and enabled. Print and Save as PDF take what WebKit has rendered; the person can wait and try again. Not blocked: a half-loaded page is still a page |
| Print | System print dialog (board frame 5): from the page share sheet, a sheet on iPhone and a form sheet on iPad. **Cancel** returns to the page (board frame 12) |
| Save as PDF, under about a second | Nothing between the tap and the share sheet |
| Save as PDF, slower than 1 second | A small non-blocking pill over the page, **Making PDF…**, with a spinner; it leaves when the share sheet appears. The pill has a visible **Cancel** button (an `xmark` icon button, string key `Cancel`); tapping it cancels (the task is cancelled, nothing is shared). VoiceOver reads the pill once |
| Save as PDF fails (WebKit returns an error, the file cannot be written) | System alert, title **Couldn’t make a PDF**, message **This page couldn’t be turned into a PDF. Try again, or use Print and choose Save as PDF.**, button **OK** |
| Page is itself a PDF (WKWebView's PDF viewer) | Print and Save as PDF both stay. P1 and P2 each test it on a fixture PDF page: P1's UI test shows the print dialog opens; whether the preview is blank is not checked by a test and is a manual check on the simulator and the iPhone 13 (open question 4) |
| Share sheet after Save as PDF | The system's, with the PDF file as the item and `.print` excluded: Save to Files, AirDrop, Mail, Messages, Books, Copy |

Print is the system's own action, so it has no string of ours. Exact English strings, with curly apostrophes (zh-Hans and zh-Hant follow in the build, with translator comments, in `Localizable.xcstrings`):

| Key | English | Where |
|---|---|---|
| `Save as PDF` | Save as PDF | page menu row |
| `Making PDF…` | Making PDF… | pill, VoiceOver value too |
| `Cancel` | Cancel | pill button (existing key if the catalog has it) |
| `Couldn’t make a PDF` | Couldn’t make a PDF | alert title |
| `This page couldn’t be turned into a PDF. Try again, or use Print and choose Save as PDF.` | (same) | alert message |
| `OK` | OK | existing key |

Identifiers for UI tests: `forumMenuSavePDF`, `pdfProgressPill`, `pdfProgressCancel`.

## 5. Accessibility

- **VoiceOver:** the Save as PDF row is a plain `Button` with a `Label`, so it reads "Save as PDF, button" like Share; Print is the system's action in the share sheet. No hint needed. The pill's label "Making PDF…" is one element and posts one announcement when it appears (`AccessibilityNotification.Announcement`); its Cancel button is a separate element ("Cancel, button"). When the share sheet appears focus moves into it as it does for Share. The alert is the system's.
- **Dynamic Type up to AX5:** menu rows are system rows and scale; the Save as PDF title never truncates (menu rows wrap). The pill uses `.footnote`/`.subheadline` text styles, no fixed sizes, wraps, and its spinner and padding use `@ScaledMetric`. Verified on a small iPhone at AX3 and AX5 (build task P2 screenshot test).
- **Contrast and mode:** system colours and materials only; light and dark follow the system. The pill uses the same material as existing overlays; no custom colours.
- **Reduce Motion:** the pill appears and leaves with `DCMotion.respecting` (a fade; none under Reduce Motion).
- **Keyboard (iPad):** the Save as PDF row is reachable by full keyboard access like the other rows. There is no ⌘P: Print is not a menu row (see the design review in the status line).

## 6. Speed budget

| Where | Cost | Gate |
|---|---|---|
| Launch, page load, navigation, scrolling, typing | **None.** One `Button` row is built when the menu opens, as Share is, and the print item is one small object made when the share sheet opens (the print formatter is a lightweight object made by WebKit when the sheet opens for the placeholder, and again when Print is chosen); no observer, no delegate, no script, no `WKWebView` configuration change, nothing stored | Cold launch, scroll and typing numbers from `scripts/ios-perf.sh` before and after (P1 and P2 each), compared with `docs/wukongmind/bench/baseline-ios-perf-sim.json` and the phone baseline (`baseline-ios-perf-iphone13.json`, phone only via `scripts/device-check.sh`): within noise. A change that moves them is a bug in this design |
| Menu opens | One more row | Menu opens in the same time as before |
| Print tap | WebKit builds the formatter and iOS builds the preview off our code | Not on any path a person has not asked for |
| Save as PDF tap | One `pdf(configuration:)` (WebKit renders off the main thread), one file write, one share sheet | **Measured in P2** on three fixtures: a short page, a 5,000-line forum thread and a very tall page (about 50,000 pt). Record time to share sheet and peak memory. Rule: if the tall page takes over 3 s or peaks over 150 MB above idle, P2 stops and asks (open question 3) instead of shipping a cap nobody chose |
| Cleanup | `removeItem` on one subfolder, at dismiss and before the next save | Not at launch |

Nothing is added to `state.json`, `UserDefaults` or the `WKWebView`.

## 7. Privacy

- Everything is on the iPhone. The PDF is made by WebKit from the page already in memory; **no request is made** to make it, and nothing is sent to a server of ours or an Agent model. The Agent has no tool for it and does not see the file.
- The PDF holds whatever the page shows, including signed-in content. That is the person's explicit action, and the file goes where the person sends it. It lives in the temporary folder only until the share sheet closes.
- Printing goes through iOS to a printer the person picks (AirPrint). The app gets no list of printers and no print history. The dialog is system UI (a separate process), so the app asks for no new permission; P1's device check confirms no local-network prompt appears for AirPrint discovery.
- No new data collected, no new tracking, no analytics event. The App Privacy answers and `PrivacyInfo.xcprivacy` do not change (file timestamp stays as declared; the code does not read file dates).

## 8. Apple review notes

Public APIs only (`UIActivityItemSource`, `WKWebView.viewPrintFormatter()`, `WKWebView.pdf(configuration:)`, `UIActivityViewController`); no entitlement, no Info.plist key, no private API. Print and Save as PDF are visible to everyone on every build: no flag, nothing hidden. A reviewer can find Print in the share sheet and Save as PDF in the page menu of any loaded page (add this to the review note's "where to find it" list only if a reviewer is asked to test file export). The content is the user's own browsing, so no guideline 5.1 collection question arises.

## 9. Build tasks

Each build is at most 300 production lines, tests first: the failing tests and an edge-case list come first on the same branch, then the code. Proof is the raw output of the named run. Ordered; P1 and P2 are independent.

| # | Task | Production lines (estimate) | Tests first |
|---|---|---|---|
| P1 | **Print in the page share sheet.** `PagePrintItem`, a `UIActivityItemSource` in `PageShareItems` (`PageShare.swift`) that returns `webView.viewPrintFormatter()` for `.print` and `nil` for every other activity. No menu row, no `PagePrint.swift`. | about 20 | Unit: the item returns the formatter for `.print` and nil for Copy, Messages and the others; the URL item still gives only the URL. UI test on the fixture page: Share shows Print, tapping it opens the print dialog, Cancel returns to the page (board frames 4, 5, 12); also a fixture PDF page (edge: print formatter on a PDF document, decides open question 4). iPhone and iPad simulators. `scripts/ios-perf.sh` before and after; on-device AirPrint is not testable (no printer): the device check is that the dialog opens on the iPhone 13, via `scripts/device-check.sh` only |
| P2 | **Save as PDF.** `PagePDF.swift` (file name sanitizer, temp folder, cleanup in `completionWithItemsHandler` and before the next save, async create with cancellation, about 110 lines), the `forumMenuSavePDF` row and the share sheet reuse with `.print` excluded (about 15), the 1 s pill with its Cancel button and the failure alert (about 40). | about 165 | Unit: file name table (slashes, colons, control characters, emoji, empty, 300 characters, reserved names), cleanup removes the folder and a second save does not find the first file, cancellation leaves no file, a failing writer shows the alert state (fake renderer behind a one-method protocol, because the real one cannot fail on cue). UI test: Save as PDF on the fixture page shows the share sheet and the temp file is a valid PDF (header `%PDF`, one page, text of the fixture present in it); AX5 and dark screenshots of the menu and the pill; the three-fixture speed numbers of section 6 in the raw output. `scripts/ios-perf.sh` before and after |
| P3 | **Strings and notes.** zh-Hans and zh-Hant for the five keys, translator comments, `docs/DEVELOPMENT.md` or `ARCHITECTURE.md` line, this doc's status line. | about 20 plus string catalog entries | String catalog test (every key has all three languages, existing i18n script) |

Total about 200 production lines in three builds, none over 300.

## 10. Open questions (each with a recommended answer)

1. **Answered by the design review:** Print is a share item, Save as PDF is the one menu row. Print alone would hide the PDF behind the print preview's share button; Save as PDF is a handful of lines more.
2. **Answered by the design review:** no ⌘P.
3. **Very tall pages (infinite scroll) in Save as PDF.** One tall page can be huge. Recommended: measure first (section 6) and cap only if the numbers fail, with the owner choosing the cap and wording; no silent truncation. A page that becomes too big for WebKit to render fails into the alert state above rather than producing a partial file.
4. **A page that is itself a PDF. Answered by the design review:** keep the work in the web view, no URL request. Print uses the web view's formatter, and Save as PDF renders the web view; no request is made for the original file. P1's fixture PDF page test proves the print dialog opens; a blank preview would be seen only by eye (manual check, not yet done).
5. **Where does Print sit for Reader or the Agent drawer?** Recommended: nowhere in v1. The Agent conversation has its own Share (`AgentPanel.swift:698`).
6. **Print the page as seen (print CSS ignored) as an option?** Recommended: no. System behaviour, one fewer choice; people who want the screen layout use Save as PDF.

## Not in this design

A document picker of our own, a Downloads folder or list (that is B5), a page-range or paper-size screen (the system dialog has them), reader mode, headers and footers, printing several tabs, the Agent reading or filing the PDF, a Settings entry, a Print menu row and ⌘P.
