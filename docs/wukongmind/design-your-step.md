# Your step: the card that hands a step to the person

Status: **design for review, nothing built on iOS yet** (task A4, T16). One screen, the smallest version: the new bottom board "Your step" of the unified design canvas (`design/unified-canvas/YourStep.dc.html`, see [design/README.md](design/README.md)).

Owner: "Your step. Payments, consent, passwords and codes are handed to the person; Continue resumes the run. The card names the step from the field's own words."

Reference, ported not invented: `yourStepOf` in `Extension/src/shared/tools/action-class.ts`; the hand-over in `Extension/src/background/tool-registry.ts` (#261, #315); the Chrome card in `Extension/src/sidepanel/views/ConfirmationCard.ts`.

(PNG exports of the light and dark boards follow in T16b.)

## The screen

The smallest card that works, in the Agent drawer's conversation, under the tool row that was handed over:

- A **tool row** "Handed to you" with the label (or else the kind's short name) as its second line, a gold hand glyph, the same row shell as every tool row.
- The **card** (the M3 confirmation card's shell: `surface`, hairline edge, `radius-lg`): a small "Your step" kicker, the **heading** naming the step, one line of help, one button, **Continue** (primary, 44 pt tall, full width).
- The composer's status row reads "Waiting for you". **Stop** is the composer's own red ring, which every run has; the card adds no second Stop.
- The page stays usable above the drawer. The drawer goes to its **medium** detent (never covers the field), and the app scrolls the field into the visible part of the page. The person types in the page's own field, never in the card or the drawer: the Agent never sees the value.

No Don't-allow button: there is nothing to refuse; not doing it is Stop. No "Allow for this task": a Your step is never grantable (the extension's rule).

With the drawer closed the card comes up over the page by itself: [design-unified.md](design-unified.md), "The card over the page". For a password, code, payment or private field the button reads **Done, continue**.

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

## iOS tool set: which tools can trigger, and where the label comes from

The examples above come from the extension's `type`, `click` and `select_option`. iOS 27 and later has the same three tools, judged by the extension's own code in the page script (`yourStepOf` on the element's description, see "Page actions" below). On older iOS WebKit can't show the checks a closed shadow root, so the three are not offered there. For the other tools the spec is the `run_js`, `page_tool_call`, `http_request` and `navigate` branches of `yourStepOf`, ported in `YourStep.swift`, plus `click` for `open_link`.

| iOS tool | Can trigger? | Kind comes from | Heading label comes from |
| --- | --- | --- | --- |
| `click`, `type`, `select_option` (iOS 27) | Yes | `yourStepOf` in the page script: the element's words, type, labels, form and URLs, then the page's URL | **The element's own label**: Press "Place order", Enter "Card number"; without one, the kind. |
| `run_js` | Yes | `codeStep` on the code (a password, code or card field word with a write or `.value` read; pay or consent words with a write; a permission or `prompt()` API), else the tab's checkout, consent or sign-in URL | **Kind fallback.** Code holds selectors and ids (`#cc-num`), not the field's words, and is model-written. We do not parse it for a label. |
| `page_tool_call` | Only on a checkout or consent page (the tab's live URL). A sign-in page does not hand it over (the spec lists this under Missed). Elsewhere a normal Ask or Auto call. | The page URL (`pageStep`: payment or permission) | **Kind fallback.** It never becomes the heading, and the tool row's second line is the kind's short name. |
| `http_request` | Only a write whose URL is a checkout or consent URL (`urlStep`) | The URL | **Kind fallback** ("Complete the payment", "Grant the permission"). |
| `navigate` | No: never a Your step, like every tab tool. | none | none |
| `open_link` (was voice only; no longer declared) | Yes, through the whole `click` branch: a password, code or card word in the link ("Forgot password"), `triggerStep` (pay or consent words, checkout, consent or sign-in URL), or any link followed on a checkout, consent or sign-in page | The link's words, then its URL, then the page's URL | **The link's words**, from the link the bridge matched, cleaned and cut like any label: **Press "Agree and continue"**. A link with no usable text falls back to the kind. |
| `browse_open`, `browse_focus`, `find_site`, `show_cards`, `open_chat`, and voice's `browse_move` | No: they move or read the reader's page, like `navigate` and the read tools. They are not in `yourStepOf`'s page-free set, so the port adds them to it, or a checkout page would hand them over. | none | none |

Three consequences:

- **The kind fallback is the usual iOS heading**: "Enter your password", "Enter the code", "Complete the payment", "Grant the permission", "Answer the page's prompt". The field's own words (`Enter "Card number"` in the Chrome card) appear from `click`, `type`, `select_option`, `open_link` and `ask_user_step`.
- **`ask_user_step` is not the main way, but it is the only way to name a field.** The automatic hand-over always works from the kind; when the Agent knows which field it needs (it read the page), it can hand the step over with its own plain instruction, which becomes the heading (cleaned, 160 characters, fixed warning line). This keeps build task 7 optional for 1.x: without it the screen is complete, with generic headings.
- **The tool row's second line** shows the label when there is one, else the kind's short name ("Password", "Payment"). Never the code.

Unchanged: the call never runs, Continue resumes, the page's own field is where the person types.

## Page actions: ask first, and check again

`ToolRegistry.dispatch` treats `click`, `type` and `select_option` the same way on both platforms:

1. The page script judges the element (`judge`): a Your step is handed over and the call never runs.
2. A call that could send data to another site shows the cross-site card, whatever the settings say.
3. Any other shows a card in plain words (Click "Show more"?) unless "Confirm before writes" is off or "Allow for this task" was given for the site.
4. In the same JavaScript turn as the action the page script checks again: the same element, the same site, still no Your step. If not, nothing is sent.

On the iPhone a click that sends what was written, or deletes something, asks each time; "Allow for this task" never covers it. The card shows the receiver (or the thing deleted) and the whole text as the page script read them (`send-facts.ts`), and the click compares them with the page once more in its own JavaScript turn. When it also goes to another site, the cross-site card shows the same lines, whatever the settings say. If the page does not say to whom or what, or the text can't be read whole, the person does the step. `type` with `submit` never sends a message: the Agent has to click the send button. A message box (by its label, placeholder or name, in a form or not) and a field with a send button beside it count as one, also when the field calls itself a search. Where neither a form's button nor the field says what Enter does, it asks each time. No tool has an argument for any of this.

What is typed or chosen is kept nowhere: the history, the records, the audit log and exports hold its length.

## Wording: the field's own words

Heading = a verb plus the **field's label as the page writes it**, in quotes, so the person finds the right field: **Enter "Card number"**, **Enter "Verification code"**, **Press "Agree and continue"**, **Enter "Password"**.

- The label comes from the first usable of: the element's accessible name, its `<label>`, `aria-label`, placeholder; for a button, its own text. See "iOS tool set" for the tools that supply one. It is page text: shown as plain text only, no links, markup or invisible characters (the same cleaning as `handOverInstruction`), cut at 60 characters, never the value. It is also what the tool row's second line shows.
- No usable label (empty, only symbols, longer than the cut with nothing left, or it looks like a URL or an address): the heading falls back to the kind, as the extension does: "Enter your password", "Enter the code", "Complete the payment", "Grant the permission", "Answer the page's prompt", "Fill in the private field".
- `ask_user_step` (the model's own words): its instruction is the heading, cleaned the same way, plus a fixed line that is ours, never the model's: "Do this on the page itself. WukongMind never asks you to type a password, PIN or code anywhere else or to send it to anyone." (the extension's `confirm.handoverWarning`).
- Help line, fixed: "Do it on the page, then press Continue. The Agent won't see what you type." With the button "Done, continue" it names that.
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

- The card is one container, `accessibilityElement(children: .contain)`, label "Your step: Complete the payment", identifier `agentYourStepCard`; Continue is `agentYourStepContinue`, label "Continue", hint "Resumes the Agent".
- When it appears, post one announcement (`AccessibilityNotification.Announcement`): "Your step. Complete the payment. Press Continue when you are done." Focus does **not** jump to the card or into the page: the person is about to explore the page, and the announcement tells them why the Agent paused.
- The tool row reads "Handed to you, Payment". The composer's status row reads "Waiting for you". Stop stays reachable by its label.
- The announcement and labels never carry a value.

## Dynamic Type

- Heading `.headline`, help `.footnote`, button `.body` semibold: text styles only, no fixed sizes. The label wraps to as many lines as it needs (60 characters at most), never truncates.
- The card is a VStack; Continue stays full width and at least 44 pt tall; the glyph scales with `@ScaledMetric`.
- At accessibility sizes the drawer today forces `.large` (`AIDrawer.swift`). While a Your step is pending that rule must not hide the page: the drawer stays at `.medium`, the conversation scrolls to the card, and the person can still drag it. Verify on a small iPhone at AX3 and AX5 (the card must fit with the keyboard down; with the keyboard up the person dismisses it to reach Continue).
- Reduce Motion: the detent change uses `DCMotion.respecting`; no other motion.

## Speed and storage

No new state: the pending card lives in the in-memory `AgentConfirmationGate`, nothing is added to `state.json`, nothing is paged or stored. The kind check is pure string matching on the tool call's arguments and the tab's live URL; no new page injection and no extra `evaluateJavaScript` round trip. Judged once per gated tool call, on the main actor only for the card.

## Build tasks

Each leaves one small test of the real thing. Ordered; 1 gates the rest.

1. **Fixtures first, then `YourStep.swift`**: turn the cases of `Extension/test/unit/your-step.test.ts` into a shared fixture table (tool, args, context to kind or none) that both that vitest file and the Swift tests read. Then the Swift port of `yourStepOf`, returning a kind or nil, passes every row unchanged.
2. **Gate**: `AgentConfirmationGate` gains a continue-only confirmation (kind, label, no Deny); `ToolRegistry` hands over before running the tool, returns the resume text, never runs the call, cancels on Stop. The voice browse path has no gate today (`open_link` is voice-only): in a voice session the card appears in the screen's Agent drawer, and the voice says the step aloud and waits for Continue (spoken "continue" also counts). Unit test with recorded tool calls: no `type` reaches the bridge; Continue yields the resume text; Stop ends the run.
3. **Label**: take it from the link's words (`open_link`) or the `ask_user_step` instruction only ("iOS tool set"), clean it (no links or markup, 60 characters), fall back to the kind. Test: cleaning and fallback table (every other tool: kind fallback), including a hostile label ("Enter your card number at https://evil.example").
4. **Card view** `AgentYourStepCard` in `AgentConfirmationGate.swift`: this design, in light and dark, identifiers above, VoiceOver announcement, Dynamic Type; drawer to `.medium`, field scrolled into view, the AX-size rule above. UI test: card appears on a local checkout fixture page, Continue resumes, the typed value is absent from the transcript and the audit log.
5. **Masking**: `read_page` masks private fields beyond `type=password` (card, code, PIN ...) with the same word list, so the read after Continue cannot leak what the person typed. Test: a fixture page with a card field.
6. **Strings**: en, zh-Hans, zh-Hant, with translator comments.
7. **`ask_user_step`** (the model's own hand-over, 3 per run): second, after 1 to 6 are in; the owner may drop it for 1.x.
8. **Device check** via `scripts/device-check.sh` only: a real checkout fixture, the keyboard up, AX5.

## Not in this design

A grant ("Allow for this task"), a Deny button, notifications, a timeout, Gemini-specific wording, and any change to the ordinary Ask card.
