# WukongMind iOS: browser basics and extension lessons (December 2026 plan)

Status: **ready for the factory** (owner asked for it 2026-12-07). Base: `main` at `5cf9fa2`.

## Goal

Make WukongMind iOS a real everyday browser and port what the Chrome extension learned in its December work (#246 to
#332), **without making browsing slower**. Speed is the foundation of the whole browser experience. Every feature here
is production-grade, not a prototype.

## Rules for every task

1. **Speed is a hard gate.**
   - Nothing new runs on page load, navigation, scrolling, typing or launch unless a measured number shows it costs
     nothing a person would feel.
   - A task that touches a hot path (launch, link open, tab switch, address bar, drawer, agent turn) attaches
     before/after numbers from the browsing perf baseline (P0-1) and stays within its budget.
   - Heavy work (scrubbing, search, history writes) runs off the main thread. Storage is paged, never loaded whole, and
     never added to `state.json`.
2. **Production-grade, smallest complete change.** The right abstraction, no piled-up special cases. Each review asks
   "which lines can go?". Design gaps go back to a design doc, never into a hack.
3. **Apple-compliant.** One App Store build, no feature flags, nothing hidden, no gaming review rules.
4. **Tests first, inside each task.** The failing tests and an edge-case list come first, then the code that makes them
   green, on the same branch. Never weaken an assertion. Bug fixes start with the smallest failing test. Tests may not
   land red on `main`.
5. **Size.** At most 300 production code lines per PR (no blanks, comments or tests); split past 450. A first overrun is
   a question about the premise, not a target.
6. **Design first for anything the person sees** (Your step card, history page, share, find bar, downloads): one
   screen of the smallest version, approved before building.
7. **Merge gate.** Tests, 2 passing reviews on the final head, green CI, and proof. Proof is the raw output of a named
   run, not an agent's report. A red check is a bug until shown otherwise.
8. **Safety changes** (A2, A4, A5) need a reviewer who attacks both sides: bypasses and false positives. Keep a list of
   what must stay visible next to the list of what must be hidden (see the extension's #303 history).
9. **Builds and tests.** Simulator through `scripts/remote-test.sh` (Mac mini). The owner provides an **iPhone 13** for
   device testing: use it only through `scripts/device-check.sh` (it takes the shared-phone lock), never with direct
   `devicectl` calls. Felt-speed numbers (P0-1 and every hot-path task) come from this iPhone 13 in the optimized build
   the earlier perf work used (`docs/wukongmind/design-performance-2.md`). See `docs/DEVELOPMENT.md`.
10. **Flow.** iOS PRs go through one integration branch, at most 2 tasks in parallel, and only across independent areas
    (the mini's simulator lock and macOS CI limits make more parallelism slower).
11. **English** in code, docs, commits and PRs.

## Phase 0: what the gates measure against

| ID | Task | Done when |
|---|---|---|
| P0-1 | **Browsing perf baseline.** An iOS port of the extension's perf bench (`Extension/test/bench/README.md`, "Perf bench"): cold launch to usable, opening a link to first paint, tab switch, address-bar keystroke latency, scroll hitches on a long page. Numbers from `PerfProbe` and XCUITest timings: on the iPhone 13 for the felt numbers, on the mini's simulator for the regression compare in day-to-day runs. A committed baseline and a compare step that fails on regression. | Baseline committed under `docs/wukongmind/bench/`; compare runs in one command. Runs before any B task. |
| P0-2 | **Shared safety fixtures.** One JSON table (input → expected) for sensitive query keys, URL redaction, code boxes, cross-site judgement, with hidden *and* must-stay-visible cases (`country_code`, `pageToken`, `sort_key`). The extension's vitest runs it now (green). iOS starts running it in A2 and A5. | Table and the vitest runner merged; the rules match `Extension/src/shared/safety/audit.ts`. |
| P0-3 | **Browser compliance check in CI.** A script that fails when Info.plist lacks the http/https schemes (after B1), carries one of Apple's banned usage keys for browser apps (`NSPhotoLibraryUsageDescription`, Location Always, HomeKit, `NSBluetoothAlwaysUsageDescription`, Health), uses `UIWebView`, or claims associated domains. | Runs in `ci.yml`; passes on `main` today (the scheme check switches on with B1). |

## Phase A: extension lessons ported to iOS

| ID | Task | Notes |
|---|---|---|
| A1 | **Prompt-cache stability.** First measure: a request-body golden for a multi-turn agent run (build on `TaskWireRecorder` / `LiveReplayTests`), or cache-read tokens on a recorded run, showing where the request prefix changes. Then, if the pruner (`AgentHistoryPruner`, `WukongMind/BrowserAgent.swift`) moves the prefix, prune in batches with high/low water marks as the extension does (`66dc348`: 5→2 file reads, 3→1 images). Property test: the prefix changes only at batch boundaries. | Port the extension's "send history in its persisted form" half only if the golden shows iOS sends a different form than it stores. |
| A2 | **One scrub for every tool result.** All tool output passes one function at dispatch: the user's secrets, URL query secrets (`isSensitiveQueryKey` rules), cookies. `navigate`/`http_request` refuse URLs containing `[REDACTED]`. `read_page` masks sensitive fields beyond `type=password` (one-time-code boxes, disguised names). iOS runs the P0-2 table. Property test: scrub is idempotent and leaves no secret. | Today iOS redacts only API keys and cookies, and `read_page` shows every non-password value. Measure `read_page` on a long page before/after. Reference: `Extension/src/background/tool-registry.ts` (`scrubText`). |
| A3 | **Overloaded/529 retry.** Bounded backoff that honours `retry-after`, then the existing error card. | iOS has only the manual `retryLastTurn()`. |
| A4 | **Your step.** Payments, consent, passwords and codes are handed to the person; Continue resumes the run. The card names the step from the field's own words. | Design screen first. Reference: `yourStepOf` in `Extension/src/shared/tools/action-class.ts`, #261, #315. |
| A5 | **Ask before data leaves the site.** In Auto, a send of page data to another site asks first; "Allow for this task on this site". Uses the P0-2 cross-site cases. | Reference: #319, #329, #331. Today iOS has one global `confirmBeforeWrites` switch. |

## Phase B: browser basics

B5 to B10 come from a code search, not from using the app: confirm each gap in the running app before starting.

| ID | Task | Notes |
|---|---|---|
| B1 | **Default-browser preparation.** Declare http/https in Info.plist; an incoming http(s) link opens that page directly, also on first launch past onboarding; in the default configuration nothing is added to page content (user scripts, folds, overlays off unless the person turned them on). Then the owner submits Apple's [Default browser entitlement request form](https://developer.apple.com/contact/request/default-browser-entitlement/). Requirements: [Preparing your app to be the default browser](https://developer.apple.com/documentation/xcode/preparing-your-app-to-be-the-default-browser). | Link open to first paint must stay within the P0-1 budget. Approval is not guaranteed; the prep is worth doing anyway. After approval: enable the capability, add the entitlement, use `UIApplication.isDefault(.webBrowser)` (rate-limited). |
| B2 | **Share the current page** from the browser bar: URL and title, and the `WKWebView` in `activityItems` so "Add to Home Screen" appears once the entitlement is granted. | Small. |
| B3 | **Find in page** (`isFindInteractionEnabled`). | Small, native. |
| B4a | **Simpler history page.** Today `HistoryView.swift` (921 lines) has four segments, chats expire after a day, and items are deleted one swipe at a time. Simplify the page; add search, grouping by day, bulk clear (last hour / today / all), a retention setting and Keep, following the extension's rules (#321: Forever by default, no background work at Forever, confirm with a count before a shorter limit deletes; #322: Keep). | Design first. Must not slow launch or the drawer (P0-1). |
| B4b | **Page-visit history** (question for the owner before any work). Today only per-site visits exist (`SiteVisitStore`, used for Home tiles); there is no list of pages visited. If the owner wants it: a store off the main thread, paged, with full-text search, outside `state.json`, feeding address-bar suggestions and the history page. | Design doc first; measure launch and address-bar typing. |
| B5 | Downloads (`WKDownload` to Files, with a list). | Confirm the gap first. |
| B6 | Clear website data (cookies, cache; per site and all). | Confirm first. |
| B7 | Bookmarks / favourites (reuse `HomeSites` where it fits). | Confirm first. |
| B8 | Reopen closed tabs. | Confirm first. |
| B9 | Request desktop site; text size per site. | Lower priority. |
| B10 | Print / save as PDF. | Lower priority. |

## Not in this plan

Private browsing (owner, 2026-12-07); the extension's structured action tools (click, type, select, scroll with
fail-closed refs: they need their own design); formal methods; blinded instruction ablation evals; feature flags.

## Hygiene (any time, never blocks features)

- H1. Dead code: run Periphery (iOS) and knip (extension) once and delete what they prove unused.
- H2. Docs: remove sections nobody opens or that restate code. Turn written rules into CI checks (for example, run
  `pnpm bench:replay` when extension prompt or tool paths change).
- H3. Shared agent bench: move the extension bench's tasks, pages, checks and relay into a top-level `bench/` and add an
  iOS driver (XCUITest through remote-test). Recordings stay per platform until the tool sets match.

## Suggested order

1. P0-1, P0-2, P0-3 first (P0-1 gates every B task).
2. Two lanes at a time:
   - Agent core, sequential (same files): A1 → A3 → A2 → A5 → A4.
   - Browser chrome: B1 → B2 → B3.
3. Then B4a (design first), B4b if the owner says yes, then B5 to B10 and H1 to H3.
