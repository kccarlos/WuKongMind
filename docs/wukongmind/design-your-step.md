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

Pure and deterministic, the same input gives the same answer; when unsure the answer is "write" (the normal Ask card or Auto), never a silent pass. Ported from `yourStepOf`; `docs/wukongmind/safety-fixtures.json` (#333) has no Your step rows yet: build task 1 adds them.

The tool call **never runs**. A card appears when:

| Tool call | Handed over when | Kind |
|---|---|---|
| `type`, `select_option` | The target field is private: the page bridge marks it (`[private field]`), its own words (name, id, autocomplete, labels) match the sensitive list in many languages (password, card number, CVC, expiry, one-time code, PIN, IBAN, SSN, security question ...), or its form posts to a sign-in, verification or card path (`/login`, `/otp`, `/card`) | The field's own words first: `password`, `code`, `payment`; else `password` on a sign-in page or form; else `private` |
| `type` with submit, `select_option` | The target's form action, or the page, names a pay, consent or sign-in step (pay or consent words, or a checkout, consent or sign-in URL; not button text alone) | `payment`, `permission`, `password` |
| `click`, `press_key` | The target (or the form that Enter submits) is a password, code or card field, or any password, code or card word appears in the target (a "Forgot password" link hands over too; the click rule does not use the wider private-field list), or a button whose text is a pay or consent word, or a link or form whose own URL is a checkout, consent or sign-in URL (on any page) ("Pay", "Place order", "Allow", "Agree and continue", "购买", "支付", "同意" ...; "Subscribe" counts) or the page is a checkout, consent or sign-in page (any button there) | field kind, `payment` or `permission`; else by URL; `password` for a sign-in URL or page |
| `http_request` that writes | Its URL is a checkout or consent URL (a sign-in URL alone is not) | by URL |
| `run_js`, on any page | Its code fills a password, code or card field or reads its `.value`, writes pay or consent words, calls a permission API, calls `prompt(` or `window.prompt` (`alert` and `confirm` are not handed over), or writes while naming a checkout or consent URL | field kind, `payment`, `permission`, `prompt`, by URL |
| `run_js` otherwise | The live tab is a checkout, consent or sign-in page (judged on the live URL, current and pending) and the code is not a plain read | by URL, else `password` |
| `page_tool_call`, unknown tools | The live tab is a checkout or consent page (a sign-in page alone is not) | by URL |
| `hover` | The live tab is a checkout or consent page, or a sign-in page | by URL, else `password` |
| the model's own `ask_user_step` | The model hands a step over ("Enter the code"), kind `handover` | see Wording |

Never handed over (for example): `read_page`, `screenshot`, `scroll`, `wait_for`, `reload_page`, `network_log`, `navigate` and tab tools, `inject_css`, `cookies_get`, `notify`, the `script_*` tools, `page_tools_list`, `site_learning_report`, the Agent's own workspace files, forum search and read tools (the read and page-free lists in `action-class.ts`). Reading a cart or a docs page is not paying. On a checkout, consent or sign-in page the page rule applies instead: any `click`, `press_key`, `type` or `select_option` there is handed over (by URL; `password` on a sign-in page), even a search box.

**Limits.** At most 3 `ask_user_step` hand-overs per run (automatic hand-overs have no cap; a fourth returns "you have already handed 3 steps"); `ask_user_step` needs a plain instruction of at most 160 characters.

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

1. **Fixtures first, then `YourStep.swift`**: add a `yourStep` section to `docs/wukongmind/safety-fixtures.json` (tool, args, context to kind or none), including must-not-hand-over rows (`read_page` or `scroll` on a cart, a `click` on a plain link on an ordinary page), and run it in the extension's vitest against `yourStepOf`. Then the Swift port of `yourStepOf`, `STEP_FIELDS` and the sensitive-field words, returning a kind or nil, runs the same rows.
2. **Gate**: `AgentConfirmationGate` gains a continue-only confirmation (kind, label, no Deny); `ToolRegistry` hands over before running the tool, returns the resume text, never runs the call, cancels on Stop. Unit test with recorded tool calls: no `type` reaches the bridge; Continue yields the resume text; Stop ends the run.
3. **Label**: take the field's name from the bridge's target description, clean it (no links or markup, 60 characters), fall back to the kind. Test: cleaning and fallback table, including a hostile label ("Enter your card number at https://evil.example").
4. **Card view** `AgentYourStepCard` in `AgentConfirmationGate.swift`: this design, in light and dark, identifiers above, VoiceOver announcement, Dynamic Type; drawer to `.medium`, field scrolled into view, the AX-size rule above. UI test: card appears on a local checkout fixture page, Continue resumes, the typed value is absent from the transcript and the audit log.
5. **Masking**: `read_page` masks private fields beyond `type=password` (card, code, PIN ...) with the same word list, so the read after Continue cannot leak what the person typed. Test: a fixture page with a card field.
6. **Strings**: en, zh-Hans, zh-Hant, with translator comments.
7. **`ask_user_step`** (the model's own hand-over, 3 per run): second, after 1 to 6 are in; the owner may drop it for 1.x.
8. **Device check** via `scripts/device-check.sh` only: a real checkout fixture, the keyboard up, AX5.

## Not in this design

A grant ("Allow for this task"), a Deny button, notifications, a timeout, Gemini-specific wording, and any change to the ordinary Ask card.
