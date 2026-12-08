# Your step: the card that hands a step to the person

Status: **design for review, nothing built on iOS yet** (task A4, T16). One screen, the smallest version: the new bottom board "Your step" of the unified design canvas (`design/unified-canvas/YourStep.dc.html`, see [design/README.md](design/README.md)).

Owner: "Your step. Payments, consent, passwords and codes are handed to the person; Continue resumes the run. The card names the step from the field's own words."

Reference, ported not invented: `yourStepOf` in `Extension/src/shared/tools/action-class.ts`; the hand-over in `Extension/src/background/tool-registry.ts` (#261, #315); the Chrome card in `Extension/src/sidepanel/views/ConfirmationCard.ts`.

(PNG exports of the light and dark boards follow in T16b.)

## The screen

The smallest card that works, in the Agent drawer's conversation, under the tool row that was handed over:

- A **tool row** "Handed to you" with the field's name as its second line (the page's own label), a gold hand glyph, the same row shell as every tool row.
- The **card** (the M3 confirmation card's shell: `surface`, hairline edge, `radius-lg`): a small "Your step" kicker, the **heading** naming the step, one line of help, one button, **Continue** (primary, 44 pt tall, full width).
- The composer's status row reads "Waiting for you". **Stop** is the composer's own red ring, which every run has; the card adds no second Stop.
- The page stays usable above the drawer. The drawer goes to its **medium** detent (never covers the field), and the app scrolls the field into the visible part of the page. The person types in the page's own field, never in the card or the drawer: the Agent never sees the value.

No Don't-allow button: there is nothing to refuse; not doing it is Stop. No "Allow for this task": a Your step is never grantable (the extension's rule).

## When it appears

The spec is `yourStepOf` in `Extension/src/shared/tools/action-class.ts`, and `Extension/test/unit/your-step.test.ts` is the fixture list the iOS port must pass unchanged. This doc does not restate the rules; where it and the code differ, the code is right.

In short, the tool call **never runs** and a card appears when the Agent would:

- pay or buy (payment fields, pay words, a checkout URL);
- give consent (consent words, an OAuth consent URL, permission APIs);
- enter or submit a password, a code or a card number, including a sign-in form or page;
- answer a page prompt (`prompt()`).

The page's or the target's own URL counts too (a link or form that leads to checkout, consent or sign-in). Reading a cart or a docs page is not paying: read tools (except `hover` on a checkout, consent or sign-in page) and tab tools are never handed over. When unsure the answer is "write" (the normal Ask card or Auto), never a silent pass. The model can also hand a step over itself with `ask_user_step` (kind `handover`).

Examples: `type` into a field with autocomplete `cc-number` (labelled "Card number") → Your step (payment); the same label with no such hint is still handed over, as a private field; `click` "Place order" → payment; `click` "Agree and continue" → permission; `type` into a "Verification code" field → code; `read_page` on a checkout page → not a Your step.

**Limits.** At most 3 `ask_user_step` hand-overs per run (automatic hand-overs have no cap; a fourth returns "you have already handed 3 steps"); `ask_user_step` needs a plain instruction, cut to 160 characters.

## Wording: the field's own words

Heading = a verb plus the **field's label as the page writes it**, in quotes, so the person finds the right field: **Enter "Card number"**, **Enter "Verification code"**, **Press "Agree and continue"**, **Enter "Password"**.

- The label comes from the first usable of: the element's accessible name, its `<label>`, `aria-label`, placeholder; for a button, its own text. It is page text: shown as plain text only, no links, markup or invisible characters (the same cleaning as `handOverInstruction`), cut at 60 characters, never the value. It is also what the tool row's second line shows.
- No usable label (empty, only symbols, longer than the cut with nothing left, or it looks like a URL or an address): the heading falls back to the kind, as the extension does: "Enter your password", "Enter the code", "Complete the payment", "Grant the permission", "Answer the page's prompt", "Fill in the private field".
- `ask_user_step` (the model's own words): its instruction is the heading, cleaned the same way, plus a fixed line that is ours, never the model's: "Do this on the page itself. WukongMind never asks you to type a password, PIN or code anywhere else or to send it to anyone." (the extension's `confirm.handoverWarning`).
- Help line, fixed: "Do it on the page, then press Continue. The Agent won't see what you type."
- All fixed strings in English, 简体中文 and 繁體中文, like the rest of the app. The label itself is never translated.

## Continue and Stop

- **Continue**: the run resumes. The person did the step; nothing else is asked.
- **Stop**: the composer's ring ends the run as it always does; a pending card is cancelled and the audit log records "stopped".
- Leaving the page, closing the tab or a new tab: the card stays with its tab's conversation (one conversation per tab); the run keeps waiting.
- No timeout: the person may take as long as they like. No notification.

## What the Agent sees on resume

Exactly the extension's tool result, with the tool call marked as not run:

> The user pressed Continue after being asked to do this step on the page themselves; your tool call was not run. Do not repeat it or type into that field. Read the page again to see whether the step is done.

For `ask_user_step`: "The user pressed Continue on the step you handed over. Read the page again to see whether it is done before you go on." The result carries no label, no value and no field content. Next `read_page` masks private fields' values as today (the masking list widens in the build, see tasks). Typed values the model had earlier sent are kept only as `[withheld: N chars]` and are refused if reused. The audit log records the kind and Continue or Stop, never the label or any value.

## VoiceOver

- The card is one container, `accessibilityElement(children: .contain)`, label "Your step: Enter Card number", identifier `agentYourStepCard`; Continue is `agentYourStepContinue`, label "Continue", hint "Resumes the Agent".
- When it appears, post one announcement (`AccessibilityNotification.Announcement`): "Your step. Enter Card number. Press Continue when you are done." Focus does **not** jump to the card or into the page: the person is about to explore the page, and the announcement tells them why the Agent paused.
- The tool row reads "Handed to you, Card number". The composer's status row reads "Waiting for you". Stop stays reachable by its label.
- The announcement and labels never carry a value.

## Dynamic Type

- Heading `.headline`, help `.footnote`, button `.body` semibold: text styles only, no fixed sizes. The label wraps to as many lines as it needs (60 characters at most), never truncates.
- The card is a VStack; Continue stays full width and at least 44 pt tall; the glyph scales with `@ScaledMetric`.
- At accessibility sizes the drawer today forces `.large` (`AIDrawer.swift`). While a Your step is pending that rule must not hide the page: the drawer stays at `.medium`, the conversation scrolls to the card, and the person can still drag it. Verify on a small iPhone at AX3 and AX5 (the card must fit with the keyboard down; with the keyboard up the person dismisses it to reach Continue).
- Reduce Motion: the detent change uses `DCMotion.respecting`; no other motion.

## Speed and storage

No new state: the pending card lives in the in-memory `AgentConfirmationGate`, nothing is added to `state.json`, nothing is paged or stored. The kind check is pure string matching on the target description the bridge already builds; no new page injection, no extra `evaluateJavaScript` round trip beyond the one that describes the target. Judged once per gated tool call, on the main actor only for the card.

## Build tasks

Each leaves one small test of the real thing. Ordered; 1 gates the rest.

1. **Fixtures first, then `YourStep.swift`**: turn the cases of `Extension/test/unit/your-step.test.ts` into a shared fixture table (tool, args, context to kind or none) that both that vitest file and the Swift tests read. Then the Swift port of `yourStepOf`, returning a kind or nil, passes every row unchanged.
2. **Gate**: `AgentConfirmationGate` gains a continue-only confirmation (kind, label, no Deny); `ToolRegistry` hands over before running the tool, returns the resume text, never runs the call, cancels on Stop. Unit test with recorded tool calls: no `type` reaches the bridge; Continue yields the resume text; Stop ends the run.
3. **Label**: take the field's name from the bridge's target description, clean it (no links or markup, 60 characters), fall back to the kind. Test: cleaning and fallback table, including a hostile label ("Enter your card number at https://evil.example").
4. **Card view** `AgentYourStepCard` in `AgentConfirmationGate.swift`: this design, in light and dark, identifiers above, VoiceOver announcement, Dynamic Type; drawer to `.medium`, field scrolled into view, the AX-size rule above. UI test: card appears on a local checkout fixture page, Continue resumes, the typed value is absent from the transcript and the audit log.
5. **Masking**: `read_page` masks private fields beyond `type=password` (card, code, PIN ...) with the same word list, so the read after Continue cannot leak what the person typed. Test: a fixture page with a card field.
6. **Strings**: en, zh-Hans, zh-Hant, with translator comments.
7. **`ask_user_step`** (the model's own hand-over, 3 per run): second, after 1 to 6 are in; the owner may drop it for 1.x.
8. **Device check** via `scripts/device-check.sh` only: a real checkout fixture, the keyboard up, AX5.

## Not in this design

A grant ("Allow for this task"), a Deny button, notifications, a timeout, Gemini-specific wording, and any change to the ordinary Ask card.
