# Design: the Agent's summary card collapses while it writes and opens when done (SU1d)

Owner, 2026-12-11: "那个绿框我希望可以是collapsable的，生成完了再展开，当然可以给一个collapse/expand的按钮". Design first, build after review. Nothing here is built; no app code and no prompt changes. Code facts were read at `2b640f7b`.

Boards (light and dark, iPhone and iPad panel): [SummaryCard.png](design/summary-card/SummaryCard.png), [SummaryCardDark.png](design/summary-card/SummaryCardDark.png), [SummaryCardPad.png](design/summary-card/SummaryCardPad.png), [SummaryCardPadDark.png](design/summary-card/SummaryCardPadDark.png). Source: [summary-card-boards.html](design/summary-card/summary-card-boards.html) (a plain page: open it with `?set=phone` or `?set=pad`, add `&theme=dk` for dark; the PNGs are 2x, rendered with headless Chrome). The boards are drawings of this spec, not build screenshots. **Not yet published to the design canvas** (the coordinator publishes and records the version).

**"M11" in the brief:** no document in `docs/` or file in `WukongMind/` defines it. The tokens used are the ones in design-unified.md §6 and `DesignSystem.swift`: `DCMotion.standard` (0.24 s), `quick` (0.18 s), `reduced`, `DCTheme.jade`/`jadeWash`, `radiusLg`, `controlHeight` (44), `DCAgentRing`, `DCIconButtonStyle` (hover and focus ring).

## 1. Today

- An Agent-started summary is a `summarize_topic` tool call. The card (`CapabilityThreadSummaryCard`, a `DCResultCard`) exists only once the row has finished: `BrowserAgentRunsView.capabilityEntry(for:)` returns nil while `row.isRunning`.
- While it runs, `SummaryPresentation.resolve` gets `cardRow == .pending` and `jobState == .running`, so it returns `top: .running(streaming:)`. `DrawerSummary` (mode `.top`) then draws, **above the person's bubble**, the progress card (`WorkProgressCard` with Cancel), `SummaryPlaceholder`, and the streaming sections (a jade header and `DrawerSummarySections`, each section rising 8 pt).
- When the call ends, the top goes empty (`cardRow == .card`) and the card appears below the bubble, full height, with the meta row, Retry, the stale banner and "Check for new replies" as its footer (`threadSummaryCardFooter`). So the text is seen twice and jumps.
- The transcript follows the bottom (`TranscriptFollow`). `.runFinished` jumps to an **answer** taller than 60 % of the view (`Anchor.answer`), nothing for a card.

## 2. The design in one paragraph

The card is in the run from the moment the call starts, below the bubble and the "Summarizing thread" row. While it writes it is **collapsed to a fixed height** (header, title, one live sentence, the progress row), so tokens never change the layout. When the call ends it **opens once** (240 ms, no bounce; no animation with Reduce Motion) and the view rests at the card's first line. A header row that is one 44 pt button collapses and expands it. Only the newest summary card of the conversation is open; older ones are collapsed (title and first line). Above the bubble, nothing streams.

## 3. (a) While writing

**What shows** (board A, F), top to bottom, in one card (`surface`, `hairline`, `radiusLg`, as `DCResultCard`):

1. **Header strip** (`jadeWash`, `caption` semibold, min 44 pt): `doc.text`, "Summary", the post count when known, and at the trailing edge the **working ring** (`DCAgentRing(state: .working, size: 16)`).
2. **Title** (`subheadline` semibold, 1 line, tail truncation): the thread's title.
3. **Live line** (`footnote`, `inkMuted`, **exactly 1 line**, tail truncation): the newest finished sentence of the stream, or "Writing summary…" until the first sentence ends.
4. **Progress row** (the existing `WorkProgressCard`, stage text and Cancel), directly under the card. It is today's top progress card moved; it does not move again when the card opens.

**The ring.** design-motion §2 allows one turning ring per surface, and the "Summarizing thread" ToolRow right above the card already turns (`DCToolRow`, running state). So the card's ring is the **still working picture** (the arc, no rotation), and the moving signal inside the card is the live line. The brief asks for "the running ring" in the header: it is there, still. If the owner wants it to turn, the build changes one argument (the ring's `panelVisible`/motion) and pays a second `TimelineView`; recorded here as the one deviation.

**The live line, exact rules** (a pure function, `SummaryCardPreview.newestSentence(in:)`):

- Input: the streamed text of **this call's topic** (`SummaryAppSlice.streamedSummary`, the same stream the top used). Output: plain text. No Markdown parse and no `ParsedSummaryCache` while writing.
- A sentence ends at `. ! ? 。！？` followed by a space or the end, or at a newline. Heading lines (`#`), list markers, `**`, `_` and `[#12]` citations are removed (`PostCitations.stripped`). The line shows the **last finished** sentence (the unfinished tail is never shown), so it changes once per sentence, not per token. The scan reads only the text added since the last boundary (cost proportional to new characters).
- One line at every Dynamic Type size, including accessibility sizes: the title and the live line stay 1 line each and truncate; the header strip grows with the type. The card does not get taller per token or per sentence.
- **Which topic.** The call's topic comes from the running row's arguments (`argumentsJSON`). If the stream's `topicKey` is not that topic (the person opened another page meanwhile), or it cannot be told, the line stays "Writing summary…". Text of another thread is never shown.
- **No VoiceOver traffic.** The live line is `accessibilityHidden`. The card is one element: "Summary, writing, <title>". No announcement per update. When it ends, one announcement "Summary ready" (`AccessibilityNotification.Announcement`), once, only if the card was writing on screen.
- **Speed.** The preview is a **leaf observer** (like `threadSummaryCardFooter`: an environment value read by a small view that observes `SummaryAppSlice`). `ChatThread.body` and `BrowserAgentRunsView.runSection` are evaluated **0 times** between the call starting and ending, however long the stream. See "Speed gate".

**The control while writing:** none. The text is not there yet to open, so the header has no chevron; the ring takes its place. (Showing partial text on request is a feature; out of scope.)

## 4. (b) When done

- The card **opens once**: the fixed body (title and live line) becomes title, the summary sections (`DrawerSummarySections`, single column) and the footer (meta, citation tip, stale banner, "Check for new replies"). Height animates with `DCMotion.standard` (0.24 s, inside 150 to 250 ms, no bounce). The sections do not rise 8 pt one by one here (`DCRiseIn` is not used for the open): one height change, content fades with `DCMotion.quick`.
- **Reduce Motion: no animation at all** (the brief wins over the 0.15 s `reduced` fade of the general motion rule, which has nothing to fade here). The build sets the state with an animation-less transaction (`Transaction.disablesAnimations`), not `withDCAnimation`; `MotionTests` only fails on bare curves, and this uses none.
- "Once": the writing → done transition opens the card exactly when the person has not toggled it during writing (they cannot: no control then). A card that is already done when the thread loads follows section 7, never opens by itself.
- **The view stays at the card's beginning.** New scroll rule in `TranscriptFollow`:
  - New anchor `Anchor.card(UUID)` (the card's row id, `scrollID` on the card), new event `.cardOpened(row:, height:)` sent when a card finishes writing, with the card's laid-out height (as `AnswerExtents` does for answers).
  - If the card's height is more than 60 % of the viewport (`tallAnswerShare`) **or** its top would be above the viewport after growth, the effect is `.scrollNow(.card(row))` (first line at the top) and `phase = .detached(scrolledUp: true)`. A short card is shown whole where it is (bottom-follow keeps it visible).
  - Precedence: same guards as `.runFinished`: not while the person is scrolling, not when scrolled up, not while settling. A person who scrolled away keeps their position.
  - After a card-open anchor, **later growth (the Agent's reply, "Steps" folding) does not follow the bottom** (the phase is detached), and a following `.runFinished` for a tall reply is skipped for this run, so the view stays at the card. The existing "Scroll to latest" button shows because the view is scrolled up.
  - While writing there is nothing to follow: the card has a fixed height, so no `contentGrew` fires per token.
- The progress row under the card goes away when the call ends (the footer takes over, as today under a card).

## 5. (c) The control and the collapsed look

**Control.** The **whole header strip is one button** (full width, min height 44 pt = `DCTheme.controlHeight`), so the target is never smaller than 44 pt even though the strip is 32 pt of drawing. The chevron is its picture: **`chevron.down` when collapsed (action: expand), `chevron.up` when open (action: collapse)**, 16 pt, `jade`, in a 44 × 44 trailing area. The symbol swaps with the same 0.24 s as the height; with Reduce Motion it swaps at once.

| | Rule |
|---|---|
| VoiceOver | One element, trait `.isButton` and the header trait. Label: "Summary, 12 posts" (post count only when known). Value: "Collapsed" or "Expanded". Hint: "Expands the summary" or "Collapses the summary". While writing: label "Summary, writing", no button trait |
| Identifier | `summaryCardToggle` (the card keeps `capabilityThreadSummaryCard`) |
| Keyboard (iPad, Full Keyboard Access) | Focusable; Tab reaches it, Space or Return toggles; focus ring `dcFocusRing` on the whole strip. No new shortcut (⌘J, ⌥⌘0 are taken) |
| Pointer (iPad) | `hoverEffect(.highlight)` on the strip, as `DCIconButtonStyle` does; the pointer is the default arrow |
| Haptic | `DCHaptics.tap()` on toggle, like the tool rows |
| Text selection | Selecting text inside an open card does not toggle it (only the strip toggles) |

**What collapsed shows** (board D): the strip (with the post count), the **title**, and the **takeaway**: at most **2 lines** of `footnote` `inkMuted`.

- **Takeaway is derived from the summary text that already exists**; the prompt does not change. Rule (pure `SummaryCardPreview.takeaway(from:)`): skip heading lines, blank lines and list markers; take the first body sentence of the first section (so an "Overview" or "TL;DR" section's first sentence when the model writes one); strip Markdown and citations to plain text; cap at 140 characters at a word boundary. No text yet or nothing usable: title only. Computed once when the card finishes (reads the first ~400 characters), never per body evaluation.
- The `.textSummary` card (a `summarize_topic` result with no thread shape) collapses the same way: title is its `resultSummary`, takeaway from its markdown.
- **Footer when collapsed.** The meta row, citation tip, stale banner and "Check for new replies" are hidden while collapsed (they belong to the open text). **Always visible, collapsed or not:** a failure (`SummaryFailedCard` with Retry) and a running re-summary's progress, so nothing important hides behind a collapsed card. A re-summary started from the footer ("Check for new replies", Retry, stale banner) keeps the card open and shows today's progress under it; only a new Agent `summarize_topic` call makes a new writing card.

## 6. Edge cases the build must handle

| Case | Behaviour |
|---|---|
| Tool error (`row.isError`) | No card (`capabilityEntry` stays nil for errors); the writing card fades out with `DCMotion.quick` (no animation with Reduce Motion), the tool row shows the error, and the failure card with Retry shows where it does today |
| The person stops the run mid-write | Same as error: the row ends, the writing card is removed, "Stopped" shows. A partial stream is never turned into a card |
| The model finishes with an empty summary | No card (as today for an empty text summary) |
| Page changed while writing | Section 3 "Which topic": no preview, no wrong text; the card still opens when done |
| Drawer closed while writing, opened after | The card is built from the run's rows: if still running it is writing; if done it follows section 7 (no auto-open, no rise: `CardArrivals` only rises cards that arrive while the thread is on screen) |
| Citation chip tapped | Chips exist only in an open card, so a tap needs no expand. Nothing outside the card jumps into its text today (`jumpToCitation` acts on the page); the build task greps `activeCitation` and `cardRowID` to confirm |
| Two summaries in one run | Each has its own card; only the newest is open (section 7) |
| Long summary opened | Sections stay lazy (`isLazy` as today): an open card of a long summary does not lay out everything |
| Dynamic Type at accessibility sizes | Title 1 line, live line 1 line, takeaway 2 lines, all truncating; the strip grows; the 44 pt target holds |

## 7. (d) Older cards

- **Default:** a summary card is **open only if it is the newest summary card in the conversation** (any `summarize_topic` card, thread or text). Every older card is collapsed. One pure function decides: `isOpen = choice[rowID] ?? (rowID == newestSummaryRowID)`.
- **Restoring** a saved conversation, reopening a tab or the drawer applies the same rule, so the newest card is open and nothing auto-opens or animates (no "opens once" on load).
- A newer card arriving makes the older newest collapse **without animation** (it is a derived change, usually off screen; the `.cardOpened` anchor then places the view).
- **Remembered?** Yes while the panel lives, no after. A person's tap is stored in an in-memory `[UUID: Bool]` beside `expandedToolRowIDs` (`SummaryPanel.swift`, `@State`), passed down as the tool-row ids are. **Not persisted:** persisting would put a read on the conversation load path and add a field to the saved run, and the speed rule forbids work on launch and load without a number that shows it is free. The tool rows' expansion is lost the same way today, so it is consistent. If the owner wants it saved across launches, that is its own task with numbers.
- The choice is keyed by the row id, so it survives the run folding into "Steps" (cards stay outside the fold) and a conversation that gains more runs.

## 8. (e) The summary area above the bubble

- **Agent-started** means: `hasRunningThreadSummary(in: runs)` is true, i.e. a `summarize_topic` tool call of the open conversation is running. It covers a typed or tapped "Summarize this thread", the suggestion, and voice hand-offs to the Agent.
- **What shows above the bubble during it: nothing.** No placeholder, no stream, no progress. The conversation starts with the first bubble (board E).
- Not Agent-started (the summary controls, the stale banner's Update, "Summarize" from ⋯, Read it when it has to summarize first, the voice tool): **unchanged**, the top streams as today (design-unified.md §1 "One summary on screen").
- **`SummaryPresentation` change.** `CardRow.pending` becomes `.pending(UUID)`, the running row's id. In `resolve`, `cardRow == .pending(id)` with a running job returns `top: .none` and `card: .running(rowID: id)`, so `DrawerSummary` draws the progress row as the card's footer (`summaryCardFooterBody` already does this for `.running`). A `.failed` job with a pending row keeps today's `top: .failed` (the failure card with Retry), because it asks the person to act and the call's own error row sits in the run. `isPulling` progress (an explicit "pull post and replies only") stays above, unchanged, as it is not streaming. `digestWord` is unchanged ("running").
- `design-unified.md` §1 "One summary on screen (WUKO-134)" is **superseded for the Agent-started case** by this section; the build task edits that paragraph.

## 9. Speed gate (for the build task)

Owner: nothing new on page load, navigation, scrolling, typing or launch unless a number shows it costs nothing a person would feel.

- **Zero evaluations while writing:** with a recorded stream of at least 2,000 tokens, `PerfProbe` counts of `ChatThread.body` and `BrowserAgentRunsView.runSection` are 0 between the call's start and end; the leaf view's body count is at most the number of finished sentences.
- **`DrawerStreamPerfUITests.testDragWhileStreaming` before and after** on the iPhone 13 (via `scripts/device-check.sh`), Agent-started stream: ms per frame not worse beyond run-to-run noise. Record the numbers in the PR.
- **`DrawerPerformanceTests`:** the `runs-60` open and `new_run_ms` numbers (design-performance-and-state.md) do not get worse; collapsed cards are cheaper than open ones, so a conversation with many old summaries opens faster, not slower. The takeaway is computed at completion, not in a body.
- If a number gets worse, the live line is cut and the card shows "Writing summary…" only; the rest of the design stands.

## 10. Build task: every file and view

| Place | Change |
|---|---|
| `WukongMind/SummaryPresentation.swift` | `CardRow.pending(UUID)`; `resolve` and `cardRow(in:topicKey:app:)` per section 8 |
| `WukongMind/AgentPanel.swift` | `CapabilityResultEntry` gets a writing entry (`threadSummaryWriting(id:)`), made by `capabilityEntry(for:)` for a running `summarize_topic` row (today nil); `CapabilityThreadSummaryCard` and `CapabilityThreadSummaryCardBody` get the writing, collapsed and open layouts, the header button, and the "Summary ready" announcement; the `.textSummary` branch of `capabilityCard(for:)` collapses; `AgentRunSectionView.Model` carries the disclosure state (open set and newest row id); `ownsSummaryCard`/`hasSummaryCard` account for a writing row; `savedScriptEntries`/`CardArrivals.observe` account for the new entry so the open does not also rise |
| `WukongMind/ConversationViews.swift` | `DCResultCard` gets the disclosure variant (header as one 44 pt button, `isOpen`, `onToggle`, collapsed body slot) so the one component serves summary and text cards; `CardArrivals` |
| `WukongMind/SummaryPanel.swift` | `DrawerSummary` (`.top` shows nothing for an Agent-started pending summary; `summaryCardFooterBody` hides meta and the stale banner while collapsed but keeps failure and progress); `HeaderSectionObserver`/`SummarySectionObserver` pass the pending row; `@State summaryCardChoices: [UUID: Bool]` beside `expandedToolRowIDs` (line 431) into `ChatThread`/`AgentRunsContext`; the leaf preview observer reads `SummaryAppSlice.streamedSummary`; `ChatThread` sends `.cardOpened` |
| `WukongMind/TranscriptFollow.swift` | `Anchor.card(UUID)`, `Event.cardOpened(row:height:)`, the rule and precedence of section 4 |
| `WukongMind/SummaryCardDisclosure.swift` (new) | The pure functions: `isOpen(row:newest:choices:)`, `newestSentence(in:)`, `takeaway(from:)` |
| `WukongMind/AppStateDigest.swift` | Compiles against `.pending(UUID)`; the digest words do not change |
| `WukongMind/DesignSystem.swift` | Only if the strip needs a token; none is expected |
| `docs/wukongmind/design-unified.md` | §1 "One summary on screen" paragraph (superseded for Agent-started) and §6 table row "A result arrives" (the summary card opens once and the view rests at its first line) |
| `docs/wukongmind/design/summary-card/`, design README | Export the boards to the canvas and re-export (the coordinator) |
| Localizations | New strings in English, 简体中文, 繁體中文: "Writing summary…" (exists), "Summary ready", "Expands the summary", "Collapses the summary", "Collapsed", "Expanded", "Summary, writing" |

**Tests, first (failing before the code), at the lowest level that can fail:**

- `SummaryPresentationTests`: extend the table with `.pending(id)` rows (running, failed, pulling, hidden by New conversation) asserting `top: .none`, `card: .running(id)`; the existing both-cases and no-double-render invariants must still hold.
- `SummaryCardDisclosureTests` (new, table): `isOpen` (newest, older, toggled newest, toggled older, a newer card arriving); `newestSentence` (no sentence yet, mid-sentence tail, heading, list, citations, CJK punctuation, very long text, text of 1 MB runs in linear time); `takeaway` (Overview first, heading only, empty, 140-character cap, citations stripped).
- `TranscriptFollowTests`: `.cardOpened` rows: tall card, short card, user scrolling, scrolled up, settling, followed by growth and by `.runFinished` with a tall answer.
- One UI test (`DrawerUITests`, 5 runs, no retries): an Agent-started summary on a recorded model run: while writing the card exists with the toggle absent and nothing above the first bubble; when done it is open; the toggle collapses and expands it; an older card is collapsed. Reduce Motion variant is a unit-level check of the transaction, not a UI timing test.
- Existing UI tests that read `capabilityThreadSummaryCard`, `capabilityTextSummaryCard` or `summaryContent` (`DrawerUITests`, `WordPressUITests`, `IPadLayoutUITests`, `AIConsentUITests`, `SettingsNavigationUITests`, `SuggestionRowUITests`, `ShareHandoffUITests`, `OneLoopLiveAcceptanceUITests`, `PhysicalDeviceSmokeTests`, `LongThreadDrawerPerfUITests`, `DrawerStreamPerfUITests`) must be re-read: any that looks for content of a card that is now collapsed (an older card) expands it first or reads the newest. `WordPressUITests.testCitationTapTargets` and the other four `citationSummary` tests already wait for the run and scroll to the chip (flaky-tests.md); they keep working because the newest card is open.

**Edge-case list for the build's brief:** the rows of section 6 and the speed gate of section 9.

## 11. Decisions made here

1. The card's ring is the still working picture; the ToolRow's ring is the one that turns (design-motion §2). Owner can reverse.
2. During writing there is no control and no partial text.
3. Open means: newest summary card in the conversation; older collapsed; choices in memory only.
4. Reduce Motion means no animation (the brief), not the 0.15 s fade.
5. Failure of an Agent-started summary keeps its failure card at the top (it needs the person to act); only streaming and progress leave the top.

## 12. Not checked

- No build screenshots: the boards are drawings. Nothing ran on a device.
- The call's topic from `argumentsJSON` (section 3) was not read in the code: the tool's argument names must be confirmed in the build.
- Whether a card's open height can be measured before the scroll effect (section 4) was not tried; if it cannot, the event carries the height one layout later.
