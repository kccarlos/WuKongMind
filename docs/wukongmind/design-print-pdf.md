# Print and Save as PDF: design

Status: **Save as PDF (P2) built**, Print (P1) separate; design reviewed on the canvas boards (`PhonePrintPdf`, `PhonePrintPdfDark`): the pill has a visible Cancel button and tapping its body does nothing, the PDF share sheet excludes Print, and there is no Print key or ⌘P in P2. Original status: **design for review, nothing built** (task DS10, plan phase B10; follows [gaps-b5-b10.md](gaps-b5-b10.md), which found Print and PDF missing). Design only; no app code. Nothing here is built until the owner approves the screens.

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

**So the system does not cover it, and the smallest addition is two rows.**

## 2. Who it is for

Someone reading a page they want to keep or hand over: a receipt, a ticket, a recipe, a forum thread, an article. They want paper (AirPrint), or a file in Files (to attach to an email, keep offline, archive a conversation before it changes). Safari has both; a person who tries the page menu here and finds neither assumes the browser is missing a basic part. Not for: printing the Agent's conversation (it has its own Share), batch printing, PDF of several tabs.

## 3. The smallest addition

Two rows in the page menu, directly under **Share** and above **Find on Page**, shown on exactly the same condition as Share (a loaded page; not on Home):

1. **Print** (SF Symbol `printer`): opens the system print dialog for the page.
2. **Save as PDF** (SF Symbol `doc.richtext`): makes a PDF of the page and opens the share sheet with that file; the person taps **Save to Files** (or AirDrop, Mail, Books, any app that takes a PDF).

Why two and not one. The system print dialog can also save a PDF (open the preview, tap the share button), but few people know it, and the brief names Save as PDF. Why not a Files picker of our own: the share sheet already has Save to Files, Mail and AirDrop, needs no document-picker code, and does not leave files in the app's Documents folder (which `UIFileSharingEnabled` would show in Files).

### Print

- `UIPrintInteractionController.shared` with `printFormatter = webView.viewPrintFormatter()`, `printInfo` with `jobName` = page title (or the host if the title is empty), `outputType = .general`, then `present(animated:)` (iPad: from the menu button's frame if `present(animated:)` does not anchor correctly; Build task P1 checks it on the iPad simulator).
- The system owns everything after that: printer picker, copies, page range, preview, "Save as PDF" via the share button. The app adds no screen.
- Pagination, headers and background follow WebKit's print formatter (it uses the page's `@media print` rules). A page that hides content in print CSS prints that way; the doc does not promise "what is on screen".

### Save as PDF

- `webView.pdf(configuration:)` (`WKPDFConfiguration`, `rect = nil`: the whole page). Result: **one tall page** that looks like the page on screen (not paginated). That is the right file for archiving and sharing, and it keeps the on-screen layout; Print is the paginated path.
- Written to one fixed subfolder of `NSTemporaryDirectory()` as `<name>.pdf`, `name` = the page title with `/`, `:` and control characters removed, collapsed spaces, cut to 80 characters; if empty, the host. Then handed to `PageShareSheet` as a file URL item (the same sheet as Share, same detents). The subfolder is emptied when the sheet is dismissed and just before the next Save as PDF starts. Nothing runs at launch; the system also purges the temporary folder.
- Not paginated, not "reader mode", no header or footer, no URL line added: the PDF is the page.

## 4. Screens and states

There is no new screen of our own. The additions are two menu rows and, in one case, a small pill.

| State | What the person sees |
|---|---|
| Page menu, loaded page (light, dark; iPhone and iPad) | **Share, Print, Save as PDF, Find on Page** in that order, each a `Label` row like its neighbours (`01-page-menu-iphone.png` shows today's menu, which the new rows extend) |
| Page menu on Home, or a tab with no page | Neither row (same rule as Share) |
| Page still loading | Rows present and enabled. Print and Save as PDF take what WebKit has rendered; the person can wait and try again. Not blocked: a half-loaded page is still a page |
| Print | System print dialog: a sheet on iPhone, a popover or form sheet on iPad |
| Save as PDF, under about a second | Nothing between the tap and the share sheet |
| Save as PDF, slower than 1 second | A small non-blocking pill over the page, **Making PDF…**, with a spinner; it leaves when the share sheet appears. Tapping the pill cancels (the task is cancelled, nothing is shared). VoiceOver reads it once |
| Save as PDF fails (WebKit returns an error, the file cannot be written) | System alert, title **Couldn't make a PDF**, message **This page couldn't be turned into a PDF. Try again, or use Print and choose Save as PDF.**, button **OK** |
| Page is itself a PDF (WKWebView's PDF viewer) | Both rows stay. P1 and P2 each test it on a fixture PDF; if the print formatter prints blank for PDF documents, Print is hidden for them and Save as PDF shares the document's own data instead of re-rendering (open question 4) |
| Share sheet after Save as PDF | The system's, with the PDF file as the item: Save to Files, AirDrop, Mail, Messages, Books, Copy, Print |

Exact English strings (zh-Hans and zh-Hant follow in the build, with translator comments, in `Localizable.xcstrings`):

| Key | English | Where |
|---|---|---|
| `Print` | Print | page menu row |
| `Save as PDF` | Save as PDF | page menu row |
| `Making PDF…` | Making PDF… | pill, VoiceOver value too |
| `Couldn't make a PDF` | Couldn't make a PDF | alert title |
| `This page couldn't be turned into a PDF. Try again, or use Print and choose Save as PDF.` | (same) | alert message |
| `OK` | OK | existing key |

Identifiers for UI tests: `forumMenuPrint`, `forumMenuSavePDF`, `pdfProgressPill`.

## 5. Accessibility

- **VoiceOver:** both rows are plain `Button`s with a `Label`, so they read "Print, button" and "Save as PDF, button" like Share. No hint needed. The pill is one element, label "Making PDF…", and posts one announcement when it appears (`AccessibilityNotification.Announcement`), with the cancel action as its default activate ("Double tap to cancel"). When the share sheet appears focus moves into it as it does for Share. The alert is the system's.
- **Dynamic Type up to AX5:** menu rows are system rows and scale; the title of the Print and Save as PDF rows never truncates (menu rows wrap). The pill uses `.footnote`/`.subheadline` text styles, no fixed sizes, wraps, and its spinner and padding use `@ScaledMetric`. Verified on a small iPhone at AX3 and AX5 (build task P2 screenshot test).
- **Contrast and mode:** system colours and materials only; light and dark follow the system. The pill uses the same material as existing overlays; no custom colours.
- **Reduce Motion:** the pill appears and leaves with `DCMotion.respecting` (a fade; none under Reduce Motion).
- **Keyboard (iPad):** the menu rows are reachable by full keyboard access like the other rows. ⌘P is **proposed** for Print on iPad and Mac keyboards (the standard shortcut; it is added as a `.keyboardShortcut("p")` on the row, no new code path). Open question 2.

## 6. Speed budget

| Where | Cost | Gate |
|---|---|---|
| Launch, page load, navigation, scrolling, typing | **None.** Two `Button` rows are built when the menu opens, as Share is; no observer, no delegate, no script, no `WKWebView` configuration change, nothing stored | Cold launch, scroll and typing numbers from `scripts/ios-perf.sh` before and after (P1 and P2 each), compared with `docs/wukongmind/bench/baseline-ios-perf-sim.json` and the phone baseline (`baseline-ios-perf-iphone13.json`, phone only via `scripts/device-check.sh`): within noise. A change that moves them is a bug in this design |
| Menu opens | Two more rows | Menu opens in the same time as before |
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

Public APIs only (`UIPrintInteractionController`, `WKWebView.pdf(configuration:)`, `UIActivityViewController`); no entitlement, no Info.plist key, no private API. Both rows are visible to everyone on every build: no flag, nothing hidden. A reviewer can find them in the page menu of any loaded page (add this to the review note's "where to find it" list only if a reviewer is asked to test file export). The content is the user's own browsing, so no guideline 5.1 collection question arises.

## 9. Build tasks

Each build is at most 300 production lines, tests first: the failing tests and an edge-case list come first on the same branch, then the code. Proof is the raw output of the named run. Ordered; P1 and P2 are independent.

| # | Task | Production lines (estimate) | Tests first |
|---|---|---|---|
| P1 | **Print.** `PagePrint.swift` (about 40 lines: the controller, job name from title or host, iPad anchoring) and the `forumMenuPrint` row (about 10). | about 60 | Unit: job name table (title, empty title, whitespace, host fallback, very long title). UI test on the fixture page: the menu has Print on a page and not on Home; tapping it shows the print dialog (the system dialog's Cancel button appears; dismissing it returns to the page); also the fixture PDF page (edge: print formatter on a PDF document, decides open question 4). iPhone and iPad simulators. `scripts/ios-perf.sh` before and after; on-device AirPrint is not testable (no printer): the device check is that the dialog opens on the iPhone 13, via `scripts/device-check.sh` only |
| P2 | **Save as PDF.** `PagePDF.swift` (file name sanitizer, temp folder, cleanup, async create with cancellation, about 110 lines), the `forumMenuSavePDF` row and the share sheet reuse (about 15), the 1 s pill and the failure alert (about 40). | about 165 | Unit: file name table (slashes, colons, control characters, emoji, empty, 300 characters, reserved names), cleanup removes the folder and a second save does not find the first file, cancellation leaves no file, a failing writer shows the alert state (fake renderer behind a one-method protocol, because the real one cannot fail on cue). UI test: Save as PDF on the fixture page shows the share sheet and the temp file is a valid PDF (header `%PDF`, one page, text of the fixture present in it); AX5 and dark screenshots of the menu and the pill; the three-fixture speed numbers of section 6 in the raw output. `scripts/ios-perf.sh` before and after |
| P3 | **Strings and notes.** zh-Hans and zh-Hant for the six keys, translator comments, `docs/DEVELOPMENT.md` or `ARCHITECTURE.md` line, this doc's status line, ⌘P if open question 2 is approved. | about 20 plus string catalog entries | String catalog test (every key has all three languages, existing i18n script) |

Total about 245 production lines in three builds, none over 300.

## 10. Open questions (each with a recommended answer)

1. **Two rows (Print and Save as PDF) or only Print?** Recommended: two. Print alone hides the PDF behind the print preview's share button; Save as PDF is a handful of lines more.
2. **Add ⌘P for Print on iPad keyboards?** Recommended: yes, as a `.keyboardShortcut` on the row, in P3 (no new code path). Not ⌘S: it is not a standard browser shortcut for PDF.
3. **Very tall pages (infinite scroll) in Save as PDF.** One tall page can be huge. Recommended: measure first (section 6) and cap only if the numbers fail, with the owner choosing the cap and wording; no silent truncation. A page that becomes too big for WebKit to render fails into the alert state above rather than producing a partial file.
4. **A page that is itself a PDF.** Recommended: decide from P1's fixture result: if Print works, keep both rows; if blank, hide Print for `application/pdf` pages and have Save as PDF share the original file's data (a URL request per tap, no cache promise). The share sheet's URL item does not provide the file today.
5. **Where does Print sit for Reader or the Agent drawer?** Recommended: nowhere in v1. The Agent conversation has its own Share (`AgentPanel.swift:698`).
6. **Print the page as seen (print CSS ignored) as an option?** Recommended: no. System behaviour, one fewer choice; people who want the screen layout use Save as PDF.

## Not in this design

A document picker of our own, a Downloads folder or list (that is B5), a page-range or paper-size screen (the system dialog has them), reader mode, headers and footers, printing several tabs, the Agent reading or filing the PDF, a Settings entry, and any change to the Share items.
