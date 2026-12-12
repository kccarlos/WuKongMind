# DV1: device UI test run, before and after

Devices: iPhone 13 (00008110-…) and iPad (00008120-…), only through scripts/device-check.sh. iPad runs used TEST_RUNNER_DC_UI_ORIENTATION=landscape (the split layout, as the suite documents).
Logs (before): /private/tmp/claude-501/s/081197447258/scratchpad/dev23/*.log. Logs (after): /private/tmp/claude-501/s/032637397126/scratchpad/iphone-j.log (iPhone, 10 classes), /private/tmp/claude-501/s/032637397126/scratchpad/ipad-k1.log and /private/tmp/claude-501/s/032637397126/scratchpad/ipad-k2.log (iPad, same 10 classes).

## Result

| Device | Before | After |
|---|---|---|
| iPhone 13, the 10 classes of the brief | 22 failures (the three coordinator iPhone logs) | iphone-j: 101 tests, 24 skipped, 0 failures, but built 13:40, before the last test commit 5f7fe8b9 (16:07). **No iPhone run at the final head passes: every later run (iphone-r..z) is blocked by the Apple Account sign-in alert.** |
| iPad landscape, same classes | not run in landscape | 101 tests, 49 skipped, 3 failures (see the iPad section) |

No keyboard-focus failure was left on either device in the last good runs (iphone-j, iphone-m, ipad-pa/pb at their heads). Since then the iPhone is blocked by a system dialog (see "The iPhone drifted at the end"), so no iPhone run at the final head can pass.

## What was wrong, one by one

| Failure | Verdict | Evidence and fix |
|---|---|---|
| (b) "Neither element nor any descendant has keyboard focus" (AgentRing x2, BrowserTabs, Drawer jump-to-bottom) | **App bug (new task): a centre tap on the composer does not focus it on the iPhone with a page behind the drawer; the helper works around it** | Waiting for focus did not help (3 taps, 9 s, no keyboard in the hierarchy). On the iPhone, with a web page loaded behind the drawer, a tap at the centre of the composer never focused it; a tap near its leading edge did (iphone-b log: attempts 1-2 at the centre fail, attempt 3 at [0.10,0.50] gets focus). `type(_:into:)` in UITestSupport.swift waits for hasKeyboardFocus and retries at the leading edge. It is used at every composer site (the Drawer typing test uses its `focus` half). The tap hits no interrupting element (0 "Interrupting" lines in iphone-b.log) and the leading-edge tap focuses the same field, so the field is fine and XCUITest delivered the tap: the centre is a dead spot for a real finger too. Verdict: app bug, new task ("tapping the middle of the composer must focus it"). `focus()` is a positional retry, not a wait for a state; it works around the bug until that task is done. What covers the centre (an overlay, the placeholder or the mic ring) was not dumped: the iPhone has been blocked since 16:07, so that solo run belongs to the new task. |
| (a) Bookmarks x4, HomeBookmarks x4, History x3, HistoryClear x3 | Device limit | They hand the app a seeded file by path from the runner's temp directory; on a device the app has its own sandbox and cannot read it. The fixture pages are NOT the problem: the loopback server in the runner is reachable from the app on the device (WordPress and Downloads fixtures pass). `requireSharedFileSystem()` skips them with one reason, in one place. |
| (a) BrowserBarMorph page menu / crawl pages | Device limit | FixtureSpaForumServer reads `/crawl/` pages from the Mac's source tree (#filePath), absent on a device. Skipped through the same helper. |
| (c) SuggestionRow testTheRowShowsTheListMadeInSettings (both devices) | Test wrong | Three causes: the on-screen keyboard stays up after the add button (the list's Restore button was not reachable); and, in the edit alert, a tap on Save while the keyboard is up does not save (screenshot: alert still open with the typed text; fixed by tapping the alert title first, 5 of 5 passes in iphone-i). The add/Return paths already worked after the focus helper. |
| (c) SettingsNavigation testAgentWorkspaceRowOpensDocumentPicker | Test wrong | The picker is presented (screenshot, hierarchy 'Browse View (Picker)'), but a device reopens it in the last folder: it has an Open button and no Cancel. The test now accepts either and drags the sheet down when there is no Cancel. |
| (c) SettingsNavigation testSyncPageWithoutCloudKit... | Test wrong on a device | It checks the build without iCloud; the signed device build has it. Skipped on a device. |
| (c) DrawerUITests testTypingFollowUpKeepsSummaryPosition (iPad, 134.5 vs 69) | Open, possible app bug | Fails only in iPad portrait (drawer layout) with the software keyboard; passes on the iPhone and in iPad landscape. The summary moves 65 pt when the keyboard shows. Not fixed: a new task should decide. |
| DrawerUITests testFirstRunHintLayout (iPad landscape) | Test wrong | The dock hint exists only in the drawer layout; the split layout (screenshot) has none. Skipped there. |

## iPad, default portrait and landscape (round 1 follow-up)
Portrait (the layout of the coordinator's before run) at head 5f7fe8b9: ipad-pa.log (AgentRing, BrowserTabs, Drawer, SuggestionRow, BrowserBarMorph) and ipad-pb.log (SettingsNavigation, Bookmarks, HomeBookmarks, History, HistoryClear). Landscape: ipad-k1/k2 (earlier head). Portrait before: ipad/test.log in dev23 (Drawer typing and SuggestionRow failed).

| Test (iPad) | Verdict | Evidence |
|---|---|---|
| DrawerUITests testTypingFollowUpKeepsSummaryPosition (portrait) | **App bug, new task** | Measured from the conversation's top (the floating sheet moves with the keyboard, so window coordinates were not fair), the summary still moves: 44.0 vs -21.5, 65.5 pt (ipad-q, ipad-t logs). Passes on the iPhone and in landscape. The test is correct and stays red on the iPad portrait: the app scrolls the summary when the software keyboard shows in the iPad drawer sheet. |
| SettingsNavigation testEachRootRowOpensItsPageAndBackReturns ("Root row help is missing", portrait and landscape) | **Device limit** | The run trace (ipad-q test.log) shows "Found 1 interrupting element: Alert from Application com.apple.springboard" while tapping a Settings row; XCUITest cannot tap through a system alert of the lent iPad, and the failure screenshot shows the app behind it, not Settings. The alert text was not captured. |
| SettingsNavigation testDeveloperMode... | Test wrong, fixed | It expected the split digest on every iPad; in portrait the iPad uses the drawer layout. Now follows usesDrawerLayout: 5 of 5 on the iPad in portrait (ipad-t.log). |
| SuggestionRow testNotifyMeFollowsTheThread | Passes in portrait (ipad-pa, ipad-q); fails only in the landscape split layout | The failure screenshot (landscape) shows the suggestion chip row clipped at the panel's edge, with no reply; cause not isolated. Not an app bug proven. |
| SuggestionRow testTheRowShowsTheListMadeInSettings (portrait) | **App bug (new task): the app never goes idle after the add on the iPad portrait Suggestions page** | ipad-pa.log:3224-3260: after "Tap suggestionAdd" (t=20.56 s) every step logs "App animations complete notification not received, will attempt to continue." (60 s each, 28 times, all in this one test, no springboard alert, no such line in ipad-pb or ipad-t), so the test could not finish before the device-check limit. It was not hung and the test is not at fault: XCUITest waits for the app to be idle and an app animation never ends. The same test passes on the iPhone (iphone-i) and in iPad landscape (ipad-k1). The new task must find the animation that never ends (suspects: the add animation, or the keyboard with the drawer sheet) and stop it. |
| Drawer testFirstRunHintLayout (landscape) | Test wrong, fixed | skipped in the split layout, which has no dock hint. |

Portrait totals: ipad-pb 40 tests, 18 skipped, 1 failure (the system-alert test); ipad-pa: AgentRing, BrowserBarMorph, BrowserTabs 0 failures, Drawer 1 failure (the app bug), SuggestionRow cut off by the time limit because of the app-never-idle bug above.

## The iPhone drifted at the end: cause found
The phone shows a system dialog, "Apple Account Sign In Requested" (a sign-in request from a device near Seattle, with Allow / Don't Allow), over the app (screenshot taken by the failing AgentRing run, iphone-z, attachment diag-nocomposer). It covers the screen, so the drawer button, the composer and the settings rows cannot be reached; that is the "Composer input did not appear", the focus failures and "Missing the Suggestions row" in iphone-r, -u, -v, -w, -x. The same test code that passed 5 of 5 on this phone (commit 914e365c, iphone-m) fails the same way now (iphone-y), so the change is not the cause. I did not tap Allow or Don't Allow: it is an account security prompt on the owner's lent phone. **Someone with the phone must dismiss it**, then the final-head iPhone runs (Drawer, AgentRing, SuggestionRow, 5 times each) can be repeated. The iPad's springboard alert (root-row test) is probably the same kind of prompt.

## The Drawer typing test is sound (simulator proof at this head)
iPhone simulator, 5 of 5 pass (sim-iphone2.log). iPad Air simulator, portrait: fails with 24.5 vs -21.5 (sim-ipad.log), the same bug as on the device (44.0 vs -21.5): the summary scrolls when the software keyboard shows in the iPad drawer sheet. So the app moves the summary on the iPad; the test is not what is wrong. Earlier claims "passes on the iPhone" rest on iphone-j and the simulator run above.

## A flake found by the 5x runs (fixed)
AgentRing testAIButtonTransitionsWorkingToAnswerReadyAndClearsOnOpen failed once in five on the simulator under load: the fixture's 4 s wait_for ended before the test closed the drawer and looked for "Working". The fixture now holds the run open until the test has seen "Working" (a semaphore, not a clock). After: 5 of 5 on the iPhone (iphone-m.log) and 5 of 5 on the simulator (sim2.log).

## Proof of the changes
- Raw result lines: docs/wukongmind/dv1-device-ui-evidence.txt.
- iPhone full run after: iphone-j.log, 0 failures. Focus loop: iphone-i.log, Suggestion test 5 of 5 passes without retries.
- Simulator, touched tests 5 times: see /private/tmp/claude-501/s/032637397126/scratchpad/sim.log.

## Which logs were built at the final test code
The last commit touching WukongMindUITests is 5f7fe8b9 (16:07:17). Built at or after it: iphone-r (build 16:07:22), ipad-t, ipad-pa, ipad-pb (skip-build on that build), iphone-u/v/w/x (same build), iphone-y/z (rebuilt after), sim-ipad and sim-iphone2. Built before it, so history and not proof at this head: iphone-i, iphone-j, iphone-m, ipad-k1, ipad-k2.
