# DV1: device UI test run, before and after

Devices: iPhone 13 (00008110-…) and iPad (00008120-…), only through scripts/device-check.sh. iPad runs used TEST_RUNNER_DC_UI_ORIENTATION=landscape (the split layout, as the suite documents).
Logs (before): /private/tmp/claude-501/s/081197447258/scratchpad/dev23/*.log. Logs (after): /private/tmp/claude-501/s/032637397126/scratchpad/iphone-j.log (iPhone, 10 classes), /private/tmp/claude-501/s/032637397126/scratchpad/ipad-k1.log and /private/tmp/claude-501/s/032637397126/scratchpad/ipad-k2.log (iPad, same 10 classes).

## Result

| Device | Before | After |
|---|---|---|
| iPhone 13, the 10 classes of the brief | 22 failures (the three coordinator iPhone logs) | 101 tests, 24 skipped with a stated reason, 0 failures |
| iPad landscape, same classes | not run in landscape | 101 tests, 49 skipped, 3 failures (below) |

No keyboard-focus failure is left on either device.

## What was wrong, one by one

| Failure | Verdict | Evidence and fix |
|---|---|---|
| (b) "Neither element nor any descendant has keyboard focus" (AgentRing x2, BrowserTabs, Drawer jump-to-bottom) | Test wrong; possible app bug to check | Waiting for focus did not help (3 taps, 9 s, no keyboard in the hierarchy). On the iPhone, with a web page loaded behind the drawer, a tap at the centre of the composer never focused it; a tap near its leading edge did (iphone-b log: attempts 1-2 at the centre fail, attempt 3 at [0.10,0.50] gets focus). `type(_:into:)` in UITestSupport.swift waits for hasKeyboardFocus and retries at the leading edge. It is used at every composer site. A person tapping the centre of the composer on a device may hit the same dead spot: a new task should check this (not fixed here, no app change). |
| (a) Bookmarks x4, HomeBookmarks x4, History x3, HistoryClear x3 | Device limit | They hand the app a seeded file by path from the runner's temp directory; on a device the app has its own sandbox and cannot read it. The fixture pages are NOT the problem: the loopback server in the runner is reachable from the app on the device (WordPress and Downloads fixtures pass). `requireSharedFileSystem()` skips them with one reason, in one place. |
| (a) BrowserBarMorph page menu / crawl pages | Device limit | FixtureSpaForumServer reads `/crawl/` pages from the Mac's source tree (#filePath), absent on a device. Skipped through the same helper. |
| (c) SuggestionRow testTheRowShowsTheListMadeInSettings (both devices) | Test wrong | Three causes: the on-screen keyboard stays up after the add button (the list's Restore button was not reachable); and, in the edit alert, a tap on Save while the keyboard is up does not save (screenshot: alert still open with the typed text; fixed by tapping the alert title first, 5 of 5 passes in iphone-i). The add/Return paths already worked after the focus helper. |
| (c) SettingsNavigation testAgentWorkspaceRowOpensDocumentPicker | Test wrong | The picker is presented (screenshot, hierarchy 'Browse View (Picker)'), but a device reopens it in the last folder: it has an Open button and no Cancel. The test now accepts either and drags the sheet down when there is no Cancel. |
| (c) SettingsNavigation testSyncPageWithoutCloudKit... | Test wrong on a device | It checks the build without iCloud; the signed device build has it. Skipped on a device. |
| (c) DrawerUITests testTypingFollowUpKeepsSummaryPosition (iPad, 134.5 vs 69) | Open, possible app bug | Fails only in iPad portrait (drawer layout) with the software keyboard; passes on the iPhone and in iPad landscape. The summary moves 65 pt when the keyboard shows. Not fixed: a new task should decide. |
| DrawerUITests testFirstRunHintLayout (iPad landscape) | Test wrong | The dock hint exists only in the drawer layout; the split layout (screenshot) has none. Skipped there. |

## Left on the iPad (landscape), not in the brief's list

| Failure | Verdict | Evidence |
|---|---|---|
| SuggestionRowUITests testNotifyMeFollowsTheThread: "No Following confirmation" | Unclassified, likely device state | No Allow alert appears and the agent never answers "Following."; probably the notification permission of the lent iPad. Not verified. |
| SettingsNavigationUITests testDeveloperModeShowsStateDigestAndDebugElementUpdates (line 353) | Unclassified | After the second launch the "Agent" navigation bar is not found, although the screenshot shows the Agent settings page. |
| SettingsNavigationUITests testEachRootRowOpensItsPageAndBackReturns: "Root row help is missing" | Unclassified | The failure screenshot shows the summary view, not Settings. |
These three were not in the coordinator's iPad run, so there is no "before". Each needs its own look (new tasks).

## A flake found by the 5x runs (fixed)
AgentRing testAIButtonTransitionsWorkingToAnswerReadyAndClearsOnOpen failed once in five on the simulator under load: the fixture's 4 s wait_for ended before the test closed the drawer and looked for "Working". The fixture now holds the run open until the test has seen "Working" (a semaphore, not a clock). After: 5 of 5 on the iPhone (iphone-m.log) and 5 of 5 on the simulator (sim2.log).

## Proof of the changes
- Raw result lines: docs/wukongmind/dv1-device-ui-evidence.txt.
- iPhone full run after: iphone-j.log, 0 failures. Focus loop: iphone-i.log, Suggestion test 5 of 5 passes without retries.
- Simulator, touched tests 5 times: see /private/tmp/claude-501/s/032637397126/scratchpad/sim.log.
