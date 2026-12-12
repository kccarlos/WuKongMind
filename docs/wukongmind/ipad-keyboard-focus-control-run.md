# iPad keyboard focus control run (M13b)

Question: do XCUITest's synthesized keys (`typeKey`) move keyboard focus to any control in the plain iPad browser?

Run: `scripts/remote-test.sh --sim ipad` on iPad Air 11-inch (M4), 2026-12-11 22:32. A throwaway UI test opened three fixture tabs in landscape, pressed Tab six times and then → → ←, and logged `hasFocus` for `browserBack` (disabled: no history), `browserTabsButton` and `aiPanelToggle` after each key. It then opened the tab overview, pressed → → ← Tab Tab and logged `hasFocus` for the three tab cards. Raw log: `/Volumes/Ext/dev/build/wukongmind-remote-test/M13b-1-20261211-223234-12773/run.log` (lines starting `FOCUS`).

Result: all 16 `FOCUS` lines show `hasFocus=false` for every control, including `aiPanelToggle`, a stock SwiftUI button the app does not customise. Synthesized keys focus no control, so a UI test cannot prove arrow-key focus on a tab card.

So the proof for pointer and keyboard activation is the hosted unit test `BrowserTabsTests/testOverviewTransitionMetricsAndHostedVoiceOverCardCustomActions`: it checks the hover recognizer, `canBecomeFocused`, and Return/Space (a `.select` press) on the cards, the Tabs button and Back. Coordinator decision, 2026-12-12. Real-hardware-keyboard behaviour stays unverified in the app.
