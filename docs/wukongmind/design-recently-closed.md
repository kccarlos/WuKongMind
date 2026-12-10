# Recently Closed: reopen closed tabs

Status: proposal (task DS8, B8 of the browser plan; follows [gaps-b5-b10.md](gaps-b5-b10.md)). Design only; no app code. Nothing here is built until the owner approves the screens. The screens are drawn as the boards **PhoneRecentlyClosed** and **PhoneRecentlyClosedDark** in the [design canvas](https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK) (nine frames each, numbered 1 to 9 left to right); the frame numbers below point at them. Approved after design review; the review fixes are folded in.

## 1. What exists today

G1 found B8 **partly there**: a closed tab can be undone, but only the last one and only while its toast is on screen (about 5 s).

- One slot: `lastClosedTabSnapshot` (`WukongMind/AppModel.swift:418`), set by `closeTabWithUndo` (`:1482-1536`) and **cleared when the toast ends** (`:1530-1534`) or is dismissed (`dismissTabClosedToast`, `:1565`). `toastDuration` is 5 s, 8 s with VoiceOver (`:1526`).
- What a snapshot holds: `ClosedBrowserTabSnapshot` (`WukongMind/BrowserTabs.swift:30`): the saved tab (id, URL, title, scroll, conversation id), its index, whether it was current, the page thumbnail, the conversation, whether there was one, the History run ids archived at close, and the Home tab that replaced it when it was the only tab. This is already everything a restore needs.
- Restore: `undoCloseTab()` (`AppModel.swift:1541`) calls `BrowserTabs.restoreClosedTab` (`BrowserTabs.swift:501`; reinserts at the old index, reuses the tab id, replaces a blank replacement Home tab, refuses when 30 tabs are open, never resumes a stopped run), re-persists the thumbnail and conversation sidecars, and **removes the History runs the close archived** (`:1551-1555`), so the conversation is not in History twice. Closing deletes those sidecars (`handleTabClosed`, `:1392-1398`), so a restore from a list must write them again, as undo does.
- Where Undo is: the toast, in three places (`BrowserTabsOverview.swift:487,513`, `ContentView.swift:343`).
- Where it is not: the Tabs long-press menu (`BrowserTabsOverview.swift:348-390`: New Tab, Close This Tab, the open tabs), the overview bar (`overviewBar`, `:564-640`: New tab, the count, Done), and the keyboard. The tab commands are ⌘T, ⌘W (`WorkspaceLayout.swift:229-231`, the "Browser" menu) and ⌃Tab, ⌃⇧Tab (`BrowserTabsOverview.swift:1343-1380`). No ⌘⇧T.
- Cap: 30 open tabs (`BrowserTabs.maxTabs`, `BrowserTabs.swift:180`); the full message is "30 tabs open. Close one to open another".

## 2. Who it is for

Someone who closed the wrong tab, or closed it and 20 seconds later needs the page again, and an iPad keyboard user whose hands expect ⌘⇧T (Safari and Chrome). Today the only way back is History, which has the conversation but opens a page in a new tab, with no scroll position and no thumbnail.

## 3. The design (smallest version)

**One short list, in memory.** The 10 most recently closed tabs, newest first. Closing pushes an entry; the eleventh drops the oldest. Restoring removes the entry. The single slot becomes this list: **Undo on the toast restores the newest entry**, exactly as now, so the toast, the menu row and ⌘⇧T are three doors to one function and one list.

- **Not kept across launch.** The list lives only in the running app; quitting or the system killing the app empties it. Reason: closing a tab deletes its sidecar files on purpose (`handleTabClosed`); keeping closed tabs on disk would add a new store of page addresses and chat text that Clear browsing data and Website data would also have to know about, and nothing in launch would need it. Open question 1.
- **A tab that has nothing to reopen is not listed**: a Home tab with no conversation. It still goes in the list's newest slot so the toast's Undo works as today, but the menus and ⌘⇧T skip it. (One rule in one place: `isReopenable` = has a URL or a conversation.)
- No de-duplication: two closed tabs of one page are two rows, newest first.
- **Memory.** An entry holds the thumbnail image and the conversation value the tab already held; no copy of the page, no `WKWebView` (the closed tab's view is torn down as today). Budget: 10 entries must cost under 20 MB over the same app with an empty list, measured in the build (RC1); if a thumbnail makes it more, the entry keeps the thumbnail only for the newest 3.

### Where it shows

1. **Tabs long-press menu** (iPhone and iPad, `buildMenuElements`): between the New Tab / Close This Tab section and the open tabs, a submenu **Recently Closed** (icon `clock.arrow.circlepath`) listing the entries. Not shown when the list has no reopenable entry. A row: title = the tab's title (fallback "New Tab"), subtitle = the site's host, plus " · With conversation" when it had one; a closed Home tab that had a conversation has no host, so its subtitle is "With conversation" alone. Rows use the `clock.arrow.circlepath` glyph. The submenu uses `.menuOrder(.fixed)` so the newest entry is at the top. Tapping a row reopens that tab at its old position and makes it current if it was current when closed. The last child, inline and destructive, is **Clear Recently Closed**. With 30 tabs open the rows are disabled with the subtitle "30 tabs open. Close one to open another" (as New Tab is today).
2. **Tab overview**: a button next to "New tab" in the overview bar, `clock.arrow.circlepath`, label "Recently Closed", opening the same menu (a SwiftUI `Menu` built from the same entries). Hidden while the list is empty, so the bar is as today until the first close.
3. **Keyboard**: **⌘⇧T "Reopen Closed Tab"** in the Browser menu next to New Tab (`WorkspaceCommands`, shown in the ⌘-hold shortcut list and the iPad menu bar). It restores the newest reopenable entry; dimmed when there is none or 30 tabs are open. The build checks on an iPad simulator with a hardware keyboard that `WKWebView` focus does not swallow it; if it does, it gets a priority `UIKeyCommand` like ⌃Tab (`TabKeyCommandResponder`).

After a reopen there is no toast (the person asked for it and sees the page). VoiceOver gets one announcement: "Reopened {title}."

### What the person sees (states, same in light and dark; iPhone and iPad)

| State | Tabs long-press menu | Overview bar | ⌘⇧T | Boards (frames) |
|---|---|---|---|---|
| Nothing closed yet / list empty | No Recently Closed row | No button | Dimmed | 1 (overview), 5 (menu) |
| 1 to 10 entries | Submenu with the rows, newest first, then Clear Recently Closed | Button | Reopens the newest | 3 (overview menu), 6 and 7 (long-press submenu and rows), 9 (after a reopen) |
| 30 tabs open | Rows disabled with the limit subtitle | Button, rows disabled | Dimmed | 4 (overview), 8 (menu) |
| Just closed a tab (toast showing) | Entry already in the list | Same | Same; Undo and ⌘⇧T do the same thing | 2 |

Both boards: [https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK](https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK) (`PhoneRecentlyClosed` light, `PhoneRecentlyClosedDark` dark).

Reference screenshots of the closest existing screens (simulator, iPhone, from G1): the toast and the Tabs long-press menu after the toast has gone. They show where the new section goes. They are outside the repo, in `/Volumes/Ext/dev/build/wukongmind-recently-closed/` on the Mac that ran this task: `B8-undo-toast-visible.png`, `B8-tabs-long-press-menu-after-toast.png`. Light mode only, iPhone only: the iPad overview and dark appearance were not captured because no new screen exists to compare yet; the build's UI tests (RC2) capture all four combinations.

## 4. A restore keeps undoing the conversation archive

The close archives the tab's conversation into History (`archiveTabConversationToHistory`) and records the run ids (`addedHistoryRunIDs`). Rule, unchanged: **any restore removes those runs from History**, whether it came from the toast, the menu or ⌘⇧T, and however long after the close. One function, `reopenClosedTab(entry)`, does what `undoCloseTab` does today for a chosen entry; `undoCloseTab` becomes "reopen the newest". Edge cases, each a test:

- Reopen after the toast has gone: History still holds the runs; they are removed, the conversation is back in the tab.
- Run ids already deleted by the person in History: removal by id finds nothing and is a no-op (no crash, no other run touched).
- Close, reopen, close again: the second close archives anew and the entry carries the new ids.
- Entry dropped off the list (the eleventh close) or cleared: its History runs stay, which is the right outcome: the conversation lives in History only, as today after the toast.
- Clear Recently Closed does not touch History.
- A conversation that was running when the tab closed was stopped at close; the reopened tab shows it stopped and never resumes it.
- Reopen when a blank replacement Home tab exists (the closed tab was the only one): it replaces that tab, as undo does.
- 30 tabs open: refuses, the entry stays in the list.

## 5. Strings

English below; zh-Hans and zh-Hant follow in the build (RC4), with translator comments, like the rest of the app.

| Where | String |
|---|---|
| Submenu title, overview button label | Recently Closed |
| Menu command (⌘⇧T) | Reopen Closed Tab |
| Row subtitle | {host}, or {host} · With conversation |
| Row title fallback | New Tab |
| Destructive row | Clear Recently Closed |
| Limit subtitle (existing) | 30 tabs open. Close one to open another |
| VoiceOver announcement | Reopened {title}. |

The close toast ("Tab closed." / "Tab closed. Its conversation is in History.") and Undo are unchanged.

## 6. Accessibility

Boards: `PhoneRecentlyClosed` and `PhoneRecentlyClosedDark` in the [design canvas](https://claude.ai/artifact/Daefr4AsZcSm2EWbTLU9uK), frames 1 to 9.

- Rows are native `UIAction`s: VoiceOver reads "{title}, {host} · With conversation, button"; disabled rows read "dimmed" with the limit subtitle. The overview button has the label "Recently Closed" and a large-content-viewer item, like New tab; identifier `tabOverviewRecentlyClosed`. Menu rows: identifier `recentlyClosedRow` plus the tab id.
- **At accessibility sizes the Tabs long-press menu does not open** (`BrowserTabsOverview.swift:299`), so the overview's Recently Closed button is **required**, not optional: it is the only way to the list there (and ⌘⇧T with a keyboard). Open question 3 is settled for the button.
- Dynamic Type up to AX5: menus are system-drawn and scale with the text size; the overview bar already caps its type at `xxxLarge` (`dynamicTypeSize(...xxxLarge)`) and the new button is an icon with a 44 pt target (`DCTheme.controlHeight`), so the bar does not grow. Long titles truncate in the menu (system behaviour); the full title is in the VoiceOver label.
- Keyboard: ⌘⇧T is listed under the Browser menu with its own title for discoverability; Full Keyboard Access reaches the menu items as any menu.
- Reduce Motion: reopening uses the tab insert animation the app already has; no new motion. Colour: system menu colours; the icon uses `DCTheme.ink`.
- The list is visible to VoiceOver only through these controls: there is no new screen to focus.

## 7. Speed budget

Owner rule: nothing new on page load, navigation, scrolling, typing or launch unless a measured number shows it costs nothing a person would feel.

| Where | Cost | Gate |
|---|---|---|
| Launch | none: the list starts empty and nothing is read from disk | cold-launch median and p95 within noise |
| Page load, navigation, scrolling, typing | none: no hook on the page, the web view or the address bar | `scripts/ios-perf.sh` before and after: no regression against `docs/wukongmind/bench/baseline-ios-perf-sim.json` |
| Closing a tab | one array insert of a value that already exists; at most one removal | the close-to-toast time unchanged within noise |
| Opening the Tabs menu or the overview | up to 10 `UIAction`s built from the array | menu appears as fast as today with 10 entries (measure once, 10 vs 0) |
| Reopen | exactly what undo does today | same |

Nothing is added to `state.json`, `UserDefaults` or the sidecar folders.

## 8. Privacy and Apple review

- Memory only: page addresses, titles and chat text of closed tabs are never written anywhere new, and are gone on quit. The list is cleared by **Clear Recently Closed** and by clearing browsing history (see the Clear browsing data sheet of [design-website-data.md](design-website-data.md): its history box also empties the list, whatever the range, because the entries are few and short-lived; this is one coupling). The others, each found with `git grep -n "clearAllSavedData\|resetToSingleHomeTab\|clearSavedData"`:
  - **Settings "Clear all data"** (row removed by WD4 of [design-website-data.md](design-website-data.md); then `AppModel.clearAllSavedData`, `AppModel+Onboarding.swift:386`, also the DEBUG `clear-all`) also empties the list, so no closed tab's address, title or chat is reachable afterwards from the menus or ⌘⇧T.
  - **Tab-id clash:** `clearAllSavedData` calls `tabs.resetToSingleHomeTab()`, which restarts tab numbering (`BrowserTabs.swift:585`); new tabs would then reuse ids of list entries, and `restoreClosedTab` returns an existing tab with the same id (`:502`), so a reopen would silently focus an unrelated tab. So the list is emptied **inside `resetToSingleHomeTab`'s caller path (the model's reset), not only in the Settings row**, and `reopenClosedTab` refuses an entry whose id is in use (the entry is dropped) as a second guard.
  - **Per-site clear** (`clearSavedData(forSiteURL:)`, `AppModel+Onboarding.swift:368`) drops that site's entries (same origin as the entry's URL or its archived runs), so the conversation it just deleted from History cannot come back through a reopen.
- No network, no new permission, no new entitlement, no change to the privacy manifest or the App Store privacy answers. Same behaviour as Safari's Recently Closed Tabs, so nothing unusual for review. One build, no flag, nothing hidden; the menu row exists for everyone.
- The Agent never sees the list; the model has no tool to reopen a tab.

## 9. Build tasks (each at most 300 production lines; tests first, on the same branch)

Order: RC1, then RC2 and RC3 in either order, then RC4. For each: the failing tests and an edge-case list first, then the code, never weakening an assertion; proof is the raw output of `scripts/remote-test.sh` for the named tests.

| # | Task | Size | Depends on |
|---|---|---|---|
| RC1 | **The list.** `recentlyClosed: [ClosedBrowserTabSnapshot]` (max 10) replaces `lastClosedTabSnapshot`; `closeTabWithUndo` pushes; the toast's end no longer clears it; `reopenClosedTab(id)` generalises `undoCloseTab` (which becomes "newest"); `clearRecentlyClosed()`; `isReopenable`; and the clear hooks (moved here from RC4): `clearRecentlyClosed()` from `clearAllSavedData()`/the tab reset and `clearSavedData(forSiteURL:)` for that site only. Update `BrowserTabsTests` around `:1379-1424` (the toast-expiry case now asserts the entry stays). Tests: the eight cases of section 4; eleventh close drops the oldest; order newest first; Home tab not listed but still undoable from the toast; memory of 10 entries measured; after Clear all data the list is empty, after a reset a reopen never focuses an unrelated tab, a per-site clear drops only that site's entries. | about 120 + tests | none |
| RC2 | **Menu and overview.** The Recently Closed submenu in `buildMenuElements`, the overview bar button, row subtitle and disabled state, VoiceOver announcement. UI tests: close two tabs, the menu lists both newest first, a tap reopens at the old position; limit state; light, dark, iPhone and iPad screenshots into the folder named above. | about 160 + tests | RC1 |
| RC3 | **⌘⇧T.** `WorkspaceCommand.reopenTab`, the Browser menu entry, `ContentView.perform`, dimmed state; the priority `UIKeyCommand` only if the simulator test shows the web view swallows the shortcut. Test: the command reopens the newest and does nothing on an empty list. Device check of the shortcut with a hardware keyboard via `scripts/device-check.sh` only if an iPad is available; otherwise iPad simulator with the Mac keyboard. | about 60 + tests | RC1 |
| RC4 | **Strings, clear hooks, docs.** en, zh-Hans, zh-Hant with comments; the history clear path when Clear browsing data exists (the other clear hooks landed in RC1); test: after Clear all data ⌘⇧T is dimmed; `DEVELOPMENT.md` shortcut list; launch-gate note; `scripts/ios-perf.sh` before and after into the PR. | about 80 + tests | RC2, RC3 |

## 10. Open questions (with a recommended answer)

1. **Keep the list across launch?** Recommended: no (memory only, section 3). If the owner wants it, the cost is a small file of up to 10 saved tabs plus their conversations, and the Clear browsing data sheet must delete it.
2. **How many?** Recommended: 10 (the menu stays short; Safari keeps a similar short list).
3. **Overview button, or the menu only?** Recommended: the button (required, see section 6); the overview is where people look for a lost tab, and the long-press is hard to discover.
4. **Home tab with no conversation in the list?** Recommended: not shown (nothing to reopen), still undoable from the toast.
5. **"Clear Recently Closed" row, or rely on quit and Clear browsing data?** Recommended: keep the row; a person lending the phone expects a visible way, and it is one inline action.
6. **Toast after a reopen?** Recommended: none; the page opening is the feedback; VoiceOver is told.
